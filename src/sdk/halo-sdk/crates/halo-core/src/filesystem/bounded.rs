//! A filesystem call can remain inside the OS after its caller has given up.
//! Keep the permit on the blocking side and never run a late state commit there.

use crate::harness::{ResolvedHarness, TextId};
use std::{
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use tokio::{
    runtime::Runtime,
    sync::{OnceCell, Semaphore},
};
use tokio_util::sync::CancellationToken;

const CAPACITY: usize = 16;
static FILES: Semaphore = Semaphore::const_new(CAPACITY);
static SEARCHES: Semaphore = Semaphore::const_new(10);
static POOL: OnceCell<Runtime> = OnceCell::const_new();
const QUEUE: Duration = Duration::from_secs(5);
pub(crate) const IDLE: Duration = Duration::from_secs(120);

#[derive(Clone, Copy, Debug)]
pub(crate) enum Lane {
    Read,
    Search,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Stall {
    Busy,
    Timeout(Duration),
    Cancelled,
    Setup(std::io::ErrorKind),
    Unavailable,
}

impl Stall {
    pub(crate) fn text(&self, harness: &ResolvedHarness) -> String {
        match self {
            Self::Timeout(idle) => harness.render(
                TextId::ToolsIoTimeout,
                &[("seconds", &idle.as_secs_f64().to_string())],
            ),
            Self::Busy => harness.text(TextId::ToolsIoBusy).to_owned(),
            Self::Cancelled => harness.text(TextId::ToolsGlobAborted).to_owned(),
            Self::Setup(kind) => {
                harness.render(TextId::ToolsIoSetup, &[("error", &kind.to_string())])
            }
            Self::Unavailable => harness.text(TextId::ToolsIoUnavailable).to_owned(),
        }
    }
}

pub(crate) struct Progress {
    origin: Instant,
    elapsed_ms: AtomicU64,
    stopped: CancellationToken,
}

impl Progress {
    pub(crate) fn new(stopped: CancellationToken) -> Self {
        Self {
            origin: Instant::now(),
            elapsed_ms: AtomicU64::new(0),
            stopped,
        }
    }

    pub(crate) fn cancellation(&self) -> &CancellationToken {
        &self.stopped
    }

    pub(crate) fn advance(&self) -> bool {
        if self.stopped.is_cancelled() {
            return false;
        }
        let elapsed = self.origin.elapsed().as_millis() as u64;
        if self.elapsed_ms.load(Ordering::Relaxed) != elapsed {
            self.elapsed_ms.store(elapsed, Ordering::Relaxed);
        }
        true
    }
}

pub(crate) fn read_bytes(
    file: &mut std::fs::File,
    limit: usize,
    progress: &Progress,
) -> crate::error::Result<Vec<u8>> {
    use crate::error::Error;
    use std::io::Read;
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(Error::template(
            "FILE_READ",
            TextId::ToolsFileRegularOnly,
            &[],
        ));
    }
    if metadata.len() > limit as u64 {
        return Err(Error::template(
            "FILE_READ",
            TextId::ToolsFileReadLimit,
            &[("limit", limit.to_string().into())],
        ));
    }
    let mut bytes = vec![0; metadata.len() as usize + 1];
    let mut offset = 0;
    while offset < bytes.len() {
        if progress.cancellation().is_cancelled() {
            return Err(Error::cancelled());
        }
        let end = bytes.len().min(offset + 128 * 1024);
        match file.read(&mut bytes[offset..end]) {
            Ok(0) => {
                bytes.truncate(offset);
                return Ok(bytes);
            }
            Ok(n) => {
                offset += n;
                progress.advance();
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error.into()),
        }
    }
    Err(Error::template("FILE_READ", TextId::ToolsFileGrew, &[]))
}

struct StopOnDrop(Arc<Progress>);
impl Drop for StopOnDrop {
    fn drop(&mut self) {
        self.0.stopped.cancel();
    }
}

pub(crate) async fn run<T: Send + 'static>(
    cancel: &CancellationToken,
    lane: Lane,
    work: impl FnOnce(&Progress) -> T + Send + 'static,
) -> Result<T, Stall> {
    run_with_idle(cancel, lane, IDLE, work).await
}

pub(crate) async fn run_with_idle<T: Send + 'static>(
    cancel: &CancellationToken,
    lane: Lane,
    idle: Duration,
    work: impl FnOnce(&Progress) -> T + Send + 'static,
) -> Result<T, Stall> {
    let result = run_with(cancel, lane, &FILES, QUEUE, idle, work).await;
    if let Err(reason) = &result {
        tracing::warn!(?lane, ?reason, "File operation did not finish");
    }
    result
}

async fn file_pool(
    pool: &OnceCell<Runtime>,
    build: impl FnOnce() -> std::io::Result<Runtime>,
) -> Result<&Runtime, Stall> {
    pool.get_or_try_init(|| async { build() })
        .await
        .map_err(|error| Stall::Setup(error.kind()))
}

async fn run_with<T: Send + 'static>(
    cancel: &CancellationToken,
    lane: Lane,
    capacity: &'static Semaphore,
    queue: Duration,
    idle: Duration,
    work: impl FnOnce(&Progress) -> T + Send + 'static,
) -> Result<T, Stall> {
    let acquire = async {
        let search = match lane {
            Lane::Search => Some(SEARCHES.acquire().await?),
            Lane::Read => None,
        };
        Ok::<_, tokio::sync::AcquireError>((search, capacity.acquire().await?))
    };
    let permits = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(Stall::Cancelled),
        permits = tokio::time::timeout(queue, acquire) => permits.map_err(|_| Stall::Busy)?.map_err(|_| Stall::Unavailable)?,
    };
    // Only use the blocking pool. No resident event loop or shutdown join on a session runtime.
    let pool = file_pool(&POOL, || {
        tokio::runtime::Builder::new_current_thread()
            .thread_name("halo-file-io")
            .max_blocking_threads(CAPACITY)
            .build()
    })
    .await?;
    let progress = Arc::new(Progress::new(cancel.child_token()));
    let stop = StopOnDrop(progress.clone());
    let mut task = pool.spawn_blocking(move || {
        let _permits = permits;
        progress.advance().then(|| work(&progress))
    });
    loop {
        let last = stop.0.elapsed_ms.load(Ordering::Relaxed);
        let deadline = stop.0.origin + Duration::from_millis(last) + idle;
        tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(Stall::Cancelled),
            result = &mut task => return result.map_err(|_| Stall::Unavailable)?.ok_or(Stall::Cancelled),
            _ = tokio::time::sleep_until(deadline.into()) => {
                if stop.0.elapsed_ms.load(Ordering::Relaxed) == last {
                    return Err(Stall::Timeout(idle));
                }
            }
        }
    }
}

#[cfg(test)]
pub(crate) mod pause {
    use std::{
        collections::HashMap,
        path::{Path, PathBuf},
        sync::{LazyLock, Mutex},
    };

    type Pause = Box<dyn FnOnce() + Send>;
    static PAUSES: LazyLock<Mutex<HashMap<PathBuf, Pause>>> = LazyLock::new(Mutex::default);

    pub(crate) fn install(path: PathBuf, pause: impl FnOnce() + Send + 'static) {
        assert!(PAUSES
            .lock()
            .unwrap()
            .insert(path, Box::new(pause))
            .is_none());
    }

    pub(crate) fn take(path: Option<&Path>) -> Option<Pause> {
        PAUSES.lock().unwrap().remove(path?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use tokio::sync::oneshot;

    #[test]
    fn transient_setup_failure_does_not_disable_later_file_operations() {
        let pool = OnceCell::new();
        let caller = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        caller.block_on(async {
            let error = file_pool(&pool, || Err(std::io::ErrorKind::OutOfMemory.into()))
                .await
                .unwrap_err();
            assert_eq!(error, Stall::Setup(std::io::ErrorKind::OutOfMemory));
            let recovered = file_pool(&pool, || {
                tokio::runtime::Builder::new_current_thread().build()
            })
            .await
            .unwrap();
            assert_eq!(recovered.spawn_blocking(|| 42).await.unwrap(), 42);
            let reused = file_pool(&pool, || panic!("healthy pool rebuilt"))
                .await
                .unwrap();
            assert!(std::ptr::eq(recovered, reused));
        });
    }

    #[tokio::test]
    async fn stalled_work_keeps_its_slot_until_the_os_returns() {
        static SLOT: Semaphore = Semaphore::const_new(1);
        let cancel = CancellationToken::new();
        let (release, blocked) = mpsc::channel();
        let (done, stopped) = oneshot::channel();
        let wait = Duration::from_millis(40);
        let result = run_with(&cancel, Lane::Read, &SLOT, wait, wait, move |progress| {
            blocked.recv_timeout(Duration::from_secs(3)).unwrap();
            done.send(!progress.advance()).unwrap();
        })
        .await;
        assert_eq!(result, Err(Stall::Timeout(wait)));
        assert_eq!(
            run_with(&cancel, Lane::Read, &SLOT, wait, wait, |_| 5).await,
            Err(Stall::Busy)
        );
        assert_eq!(run(&cancel, Lane::Read, |_| 42).await, Ok(42));
        release.send(()).unwrap();
        assert!(stopped.await.unwrap());
        assert_eq!(
            run_with(&cancel, Lane::Read, &SLOT, QUEUE, IDLE, |_| 9).await,
            Ok(9)
        );
    }

    #[tokio::test]
    async fn progress_extends_the_wait_and_cancellation_releases_the_caller() {
        let cancel = CancellationToken::new();
        let result = run_with(
            &cancel,
            Lane::Search,
            &FILES,
            QUEUE,
            Duration::from_millis(250),
            |p| {
                for _ in 0..8 {
                    std::thread::sleep(Duration::from_millis(50));
                    assert!(p.advance());
                }
            },
        )
        .await;
        assert_eq!(result, Ok(()));
        let (release, blocked) = mpsc::channel();
        let signal = cancel.clone();
        let result = run(&cancel, Lane::Read, move |_| {
            signal.cancel();
            blocked.recv_timeout(Duration::from_secs(3)).unwrap();
        })
        .await;
        assert_eq!(result, Err(Stall::Cancelled));
        release.send(()).unwrap();
    }
}
