pub mod admin;
mod assets;
pub(crate) use assets::try_clone_media;
mod media;
pub mod page;
mod jsonl;
mod latest;
pub use latest::latest_session;
use crate::{
    core::tool_context::history::{merge, read_snapshot, valid_record},
    error::{Error, Result},
    harness::{ResolvedHarness, TextId},
    js::{data::stringify, trim_js},
};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
};
use tokio::{
    fs::{self, File, OpenOptions},
    io::{AsyncBufReadExt, AsyncReadExt, AsyncSeekExt, AsyncWriteExt, BufReader},
};

const MAX_HISTORY_BYTES: usize = 64 * 1024 * 1024;
const MAX_RESTORE_SCAN: u64 = 256 * 1024 * 1024;
const SCAN_CHUNK: usize = 256 * 1024;
const CHECKPOINT_PROBE_BYTES: u64 = 4 * 1024 * 1024;
pub(crate) const MAX_HISTORY_MESSAGES: usize = 4096;
const MAX_LINE_BYTES: u64 = 32 * 1024 * 1024;
pub(crate) const UNSUPPORTED_MEDIA_VERSION: &str = "UNSUPPORTED_MEDIA_VERSION";

pub fn transcript_path(session_id: &str, options: &Value) -> PathBuf {
    let cwd = options["cwd"].as_str().unwrap_or("");
    let project: String = cwd
        .encode_utf16()
        .map(|code| {
            if code < 128 && (code as u8).is_ascii_alphanumeric() {
                char::from_u32(code as u32).unwrap()
            } else {
                '-'
            }
        })
        .collect();
    Path::new(&crate::tools::config_dir(options))
        .join("projects")
        .join(project)
        .join(format!("{session_id}.jsonl"))
}

pub fn resume_error(reason: &str) -> Error {
    Error::new(
        "RESUME_HISTORY_UNAVAILABLE",
        format!("Stored session history cannot be restored as recorded ({reason})"),
    )
    .with_details(json!({"name":"ResumeHistoryError","reason":reason}))
}

#[derive(Clone)]
pub struct Journal {
    inner: std::sync::Arc<tokio::sync::Mutex<JournalState>>,
    #[cfg(test)]
    checkpoint_gate: std::sync::Arc<std::sync::Mutex<Option<(tokio::sync::oneshot::Sender<()>, tokio::sync::oneshot::Receiver<()>)>>>,
    #[cfg(test)]
    append_gate: std::sync::Arc<std::sync::Mutex<Option<(std::sync::Arc<std::sync::atomic::AtomicBool>, std::sync::Arc<tokio::sync::Notify>, bool)>>>,
}
impl Journal {
    pub async fn new(session_id: &str, options: &Value) -> Result<Self> {
        Ok(Self {
            inner: std::sync::Arc::new(tokio::sync::Mutex::new(
                JournalState::new(session_id, options).await?,
            )),
            #[cfg(test)]
            checkpoint_gate: Default::default(),
            #[cfg(test)]
            append_gate: Default::default(),
        })
    }
    pub async fn append(
        &self,
        kind: &str,
        message: Value,
        uuid: &str,
        response: Option<&str>,
        strict: bool,
    ) -> Result<()> {
        #[cfg(test)]
        {
            let gate = self.append_gate.lock().unwrap().take();
            if let Some((entered, released, discovery_only)) = gate {
                let eligible = !discovery_only
                    || (kind == "user"
                        && message
                            .get("toolContext")
                            .and_then(|value| value.get("discoveries"))
                            .is_some());
                if eligible {
                    entered.store(true, std::sync::atomic::Ordering::SeqCst);
                    released.notified().await;
                } else {
                    *self.append_gate.lock().unwrap() = Some((entered, released, discovery_only));
                }
            }
        }
        self.inner
            .lock()
            .await
            .append(kind, message, uuid, response, strict)
            .await
    }
    pub async fn checkpoint(&self, messages: &[Value], summary: &str) -> Result<()> {
        #[cfg(test)]
        {
            let gate = self.checkpoint_gate.lock().unwrap().take();
            if let Some((entered, released)) = gate {
                let _ = entered.send(());
                released.await.expect("checkpoint test gate must be released");
            }
        }
        self.inner.lock().await.checkpoint(messages, summary, Checkpoint::Compact).await
    }

    pub(crate) async fn inherit(&self, messages: &[Value], from_journal: bool) -> Result<()> {
        let mut state = self.inner.lock().await;
        if !state.enabled { return Ok(()); }
        let kind = if from_journal { Checkpoint::Journal } else { Checkpoint::Imported };
        let result = state.checkpoint(messages, "History retained at the selected session boundary.", kind).await;
        match result {
            Err(error) if from_journal && matches!(error.code.as_str(), "CHECKPOINT_SIZE" | "INVALID_CHECKPOINT") => {
                tracing::warn!(session_id=%state.session_id, code=%error.code, "Selected history exceeds the durable boundary budget");
                Err(resume_error("incomplete"))
            }
            other => other,
        }
    }
    #[cfg(test)]
    pub(crate) fn pause_next_append(&self) -> (std::sync::Arc<std::sync::atomic::AtomicBool>, std::sync::Arc<tokio::sync::Notify>) {
        self.pause_append(false)
    }
    #[cfg(test)]
    pub(crate) fn pause_next_discovery_append(&self) -> (std::sync::Arc<std::sync::atomic::AtomicBool>, std::sync::Arc<tokio::sync::Notify>) {
        self.pause_append(true)
    }
    #[cfg(test)]
    fn pause_append(&self, discovery_only: bool) -> (std::sync::Arc<std::sync::atomic::AtomicBool>, std::sync::Arc<tokio::sync::Notify>) {
        let entered = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let release = std::sync::Arc::new(tokio::sync::Notify::new());
        *self.append_gate.lock().unwrap() = Some((entered.clone(), release.clone(), discovery_only));
        (entered, release)
    }
    #[cfg(test)]
    pub(crate) fn pause_next_checkpoint(&self) -> (tokio::sync::oneshot::Receiver<()>, tokio::sync::oneshot::Sender<()>) {
        let (entered, observed) = tokio::sync::oneshot::channel();
        let (release, released) = tokio::sync::oneshot::channel();
        *self.checkpoint_gate.lock().unwrap() = Some((entered, released));
        (observed, release)
    }
    pub async fn flush(&self) -> Result<()> {
        self.inner.lock().await.flush().await
    }
    pub async fn record_empty_history(&self) {
        self.inner.lock().await.record_empty_history().await
    }
    pub(crate) fn bound_live_media(&self, messages: &mut [Value], limit: usize, audio: bool, harness: &ResolvedHarness) -> usize {
        let Ok(state) = self.inner.try_lock() else { return 0; };
        if !state.enabled || !state.media_mode || state.write_failed { return 0; }
        media::bound_live(messages, limit, audio, harness)
    }
    pub(crate) async fn set_media_mode(&self) {
        self.inner.lock().await.media_mode = true;
    }
    pub async fn set_tool_context_mode(&self) {
        self.inner.lock().await.tool_context_mode = true;
    }
    pub async fn has_complete_history(&self) -> bool { let state=self.inner.lock().await;state.enabled&&!state.write_failed }
}

struct JournalState {
    path: PathBuf,
    session_id: String,
    cwd: String,
    parent: Option<String>,
    branch: Option<String>,
    enabled: bool,
    tool_context_mode: bool,
    media_mode: bool,
    write_failed: bool,
    /// The journal file is known to hold this session's records.
    established: bool,
}

async fn probe_git_branch(cwd: &str, options: &Value) -> Option<String> {
    let mut command = tokio::process::Command::new("git");
    command.args(["rev-parse", "--abbrev-ref", "HEAD"]).current_dir(cwd).env_clear()
        .envs(crate::core::conventions::merged_environment(&crate::core::conventions::process_environment(options), &[], cfg!(windows)))
        .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).kill_on_drop(true);
    #[cfg(windows)] command.creation_flags(0x08000000);
    #[cfg(unix)] command.process_group(0);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => { tracing::warn!(error=%error,"Git branch probe could not start"); return None; }
    };
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let owner = std::sync::Arc::new(crate::processes::OwnedProcesses::default());
    let process = owner.track(child, cfg!(unix));
    async fn capture(stream: impl tokio::io::AsyncRead + Unpin) -> std::io::Result<Vec<u8>> {
        let mut bytes = Vec::new();
        stream.take(1_048_577).read_to_end(&mut bytes).await?;
        Ok(bytes)
    }
    let operation = async {
        let (output, errors) = tokio::join!(capture(stdout), capture(stderr));
        let (output, errors) = (output?, errors?);
        if output.len() > 1_048_576 || errors.len() > 1_048_576 {
            process.abort_now();
            tracing::warn!("Git branch probe output exceeded its capture limit");
            return Ok(None);
        }
        let status = process.wait().await?;
        let text = String::from_utf8_lossy(&output);
        let text = trim_js(&text);
        Ok::<_, std::io::Error>((status.success() && !text.is_empty()).then(|| text.to_owned()))
    };
    match tokio::time::timeout(std::time::Duration::from_secs(2), operation).await {
        Ok(Ok(branch)) => branch,
        outcome => {
            let pid = process.id();
            process.abort_now();
            match tokio::time::timeout(std::time::Duration::from_millis(250), process.wait()).await {
                Ok(Ok(_)) => {}
                Ok(Err(error)) => tracing::warn!(?pid, error=%error, "Git branch probe exit could not be observed after termination"),
                Err(_) => tracing::warn!(?pid, "Git branch probe exit remained unconfirmed after termination"),
            }
            match outcome {
                Ok(Err(error)) => tracing::warn!(error=%error,"Git branch probe could not finish"),
                Err(_) => tracing::warn!("Git branch probe exceeded its deadline"),
                _ => unreachable!(),
            }
            None
        }
    }
}

#[derive(PartialEq)]
enum Checkpoint { Compact, Imported, Journal }

impl JournalState {
    pub async fn new(session_id: &str, options: &Value) -> Result<Self> {
        let cwd = options["cwd"].as_str().unwrap_or("").to_owned();
        let enabled = !cwd.is_empty() && options["persistSession"] != false && options["nativeQuery"] != true;
        let branch = if enabled { probe_git_branch(&cwd, options).await } else { None };
        Ok(Self {
            path: transcript_path(session_id, options),
            session_id: session_id.into(),
            enabled,
            cwd,
            parent: None,
            branch,
            tool_context_mode: false,
            media_mode: false,
            write_failed: false,
            established: false,
        })
    }

    pub async fn append(
        &mut self,
        kind: &str,
        message: Value,
        uuid: &str,
        response: Option<&str>,
        strict: bool,
    ) -> Result<()> {
        let strict = strict || media::validate_input(&message)?;
        let mut entry = json!({"type":kind});
        if let Some(response) = response {
            entry["responseUuid"] = json!(response);
        }
        entry["message"] = message;
        entry["uuid"] = json!(uuid);
        entry["parentUuid"] = json!(self.parent);
        self.metadata(&mut entry);
        let result = self.write_record(entry, self.tool_context_mode).await;
        if result.is_ok() && ["user", "assistant"].contains(&kind) {
            self.parent = Some(uuid.into());
        }
        if strict { result } else { Ok(()) }
    }

    async fn checkpoint(&mut self, messages: &[Value], summary: &str, kind: Checkpoint) -> Result<()> {
        if messages.is_empty()
            || (kind == Checkpoint::Compact && messages.len() > MAX_HISTORY_MESSAGES)
            || !messages.iter().all(valid_message)
        {
            return Err(Error::new(
                "INVALID_CHECKPOINT",
                "Compact checkpoint requires 1 to 4096 valid messages",
            ));
        }
        let snapshot = read_snapshot(messages)?;
        if snapshot.is_some() {
            self.tool_context_mode = true;
        }
        let mut entry = json!({"type":"compact_checkpoint","checkpointVersion":if snapshot.is_some() { 2 } else { 1 },"uuid":uuid::Uuid::new_v4().to_string(),"summary":summary,"messages":messages,"parentUuid":self.parent});
        self.metadata(&mut entry);
        self.write_entry(entry, self.tool_context_mode, kind == Checkpoint::Journal).await
    }

    fn metadata(&self, entry: &mut Value) {
        entry["sessionId"] = json!(self.session_id);
        entry["timestamp"] =
            json!(chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
        entry["isSidechain"] = json!(false);
        entry["userType"] = json!("external");
        entry["cwd"] = json!(self.cwd);
        entry["version"] = json!("1.0.0");
        if let Some(branch) = &self.branch {
            entry["gitBranch"] = json!(branch);
        }
    }

    async fn write_record(&mut self, entry: Value, tool_context_mode: bool) -> Result<()> {
        self.write_entry(entry, tool_context_mode, false).await
    }

    async fn write_entry(&mut self, mut entry: Value, tool_context_mode: bool, inherited: bool) -> Result<()> {
        if !self.enabled {
            return Ok(());
        }
        let entry_type = entry["type"].clone();
        let result: Result<()> = async {
            let has_context = ["user", "assistant"].contains(&entry["type"].as_str().unwrap_or(""))
                && entry["message"].get("toolContext").is_some();
            if has_context && !valid_record(&entry["message"]["toolContext"]) {
                return Err(Error::new(
                    "INVALID_TOOL_CONTEXT",
                    "Invalid tool context journal metadata",
                ));
            }
            fs::create_dir_all(self.path.parent().unwrap()).await?;
            self.media_mode |= if inherited {
                media::persist_inherited(&self.path, &mut entry).await?
            } else {
                media::persist(&self.path, &mut entry).await?
            };
            let mut stored = json!({});
            if self.media_mode { stored["mediaVersion"] = json!(1); }
            if has_context || tool_context_mode {
                stored["toolContextVersion"] = json!(2);
                stored["toolContextRecord"] = json!(has_context);
            }
            stored.as_object_mut().unwrap().extend(std::mem::take(entry.as_object_mut().unwrap()));
            let mut text = stringify(&stored);
            text.push('\n');
            if stored["type"] == "compact_checkpoint" && (text.len() > 16 * 1024 * 1024
                || stored["messages"].as_array().is_none_or(|messages| !fits_checkpoint(messages)))
            {
                return Err(Error::new("CHECKPOINT_SIZE", "Compact checkpoint exceeds the 16 MiB record or 64 MiB restoration limit"));
            }
            if text.len() as u64 > MAX_LINE_BYTES {
                return Err(Error::new("HISTORY_LINE_LIMIT", "Session record exceeds the restoration limit."));
            }
            let mut file = OpenOptions::new().create(true).append(true).open(&self.path).await?;
            file.write_all(text.as_bytes()).await?;
            file.flush().await?;
            Ok(())
        }
        .await;
        match &result {
            Ok(()) => self.established = true,
            Err(error) => {
                self.write_failed = true;
                tracing::warn!(session_id=%self.session_id, entry_type=%entry_type, code=%error.code, "Failed to append entry; transcript may be incomplete on resume");
            }
        }
        result
    }

    /// Gives a session whose history is still empty a journal, so resuming its published ID
    /// finds one. Written without the tool-context prefix so readers that predate it skip it.
    pub async fn record_empty_history(&mut self) {
        if !self.enabled || self.established {
            return;
        }
        if fs::metadata(&self.path).await.is_ok_and(|metadata| metadata.is_file()) {
            self.established = true;
            return;
        }
        let mut entry = json!({"type":"empty_history","uuid":uuid::Uuid::new_v4().to_string(),"parentUuid":self.parent});
        self.metadata(&mut entry);
        let _ = self.write_record(entry, false).await;
    }

    pub async fn flush(&mut self) -> Result<()> {
        Ok(())
    }
}

struct Record {
    message: Value,
    bytes: usize,
    reply: Option<String>,
    attached: bool,
    checkpoint: bool,
}

pub struct ReadReport {
    pub messages: Vec<Value>,
    pub damaged: usize,
    pub omitted: usize,
    pub anchor_found: bool,
    pub tool_context: bool,
    pub tool_context_damaged: bool,
    pub media_versioned: bool,
    /// The journal records an empty history, followed by no conversation record or damage.
    pub empty_history: bool,
}

// Use lengths, not allocator capacities: a checkpoint must cost the same after
// decoding. Reserve space for the ordered map, its buckets and spare array slots.
fn retained_bytes(value: &Value) -> usize {
    match value {
        Value::String(text) => text.len(),
        Value::Array(items) => items.len() * 2 * size_of::<Value>()
            + items.iter().map(retained_bytes).sum::<usize>(),
        Value::Object(fields) => 128 + fields.iter().map(|(key, item)| {
            128 + key.len() + retained_bytes(item)
        }).sum::<usize>(),
        _ => 0,
    }
}

fn fits_checkpoint(messages: &[Value]) -> bool {
    messages.iter().map(|message| retained_bytes(message) + size_of::<Record>()).sum::<usize>() <= MAX_HISTORY_BYTES
}

fn valid_checkpoint(entry: &Value, count: usize, tool_context: bool) -> bool {
    let version = entry["checkpointVersion"].as_f64();
    entry["type"] == "compact_checkpoint"
        && (version == Some(2.0) || (!tool_context && version == Some(1.0)))
        && entry["summary"].is_string() && entry["uuid"].is_string()
        && count <= 16 * 1024 * 1024
        && entry["messages"].as_array().is_some_and(|messages| {
            !messages.is_empty() && fits_checkpoint(messages)
                && messages.iter().all(valid_message)
                && read_snapshot(messages).is_ok_and(|snapshot| snapshot.is_some() == (version == Some(2.0)))
        })
}

// Seek only to complete SDK-written lines. A damaged candidate falls back to
// forward replay so the previous readable state and damage remain observable.
async fn checkpoint_offset(file: &mut File, size: u64, floor: u64, sidechain: bool, tool_context: bool) -> Result<Option<u64>> {
    static HEADER: std::sync::LazyLock<regex::bytes::Regex> = std::sync::LazyLock::new(|| {
        regex::bytes::Regex::new(r#"\n\{(?:"mediaVersion":1,)?(?:"toolContextVersion":[12],"toolContextRecord":false,)?"type":"compact_checkpoint","checkpointVersion":"#).unwrap()
    });
    // Forward replay still recognizes older checkpoints without a second full scan.
    let floor = floor.max(size.saturating_sub(CHECKPOINT_PROBE_BYTES));
    let mut end = size;
    let mut buffer = vec![0; SCAN_CHUNK + 128];
    while end > floor {
        let start = end.saturating_sub(SCAN_CHUNK as u64).max(floor);
        let len = (size - start).min(end - start + 128) as usize;
        file.seek(std::io::SeekFrom::Start(start)).await?;
        file.read_exact(&mut buffer[..len]).await?;
        if let Some(header) = HEADER.find_iter(&buffer[..len]).last() {
            let offset = start + header.start() as u64 + 1;
            file.seek(std::io::SeekFrom::Start(offset)).await?;
            let mut line = Vec::new();
            let count = BufReader::with_capacity(SCAN_CHUNK, file.take(16 * 1024 * 1024 + 1))
                .read_until(b'\n', &mut line).await?;
            let Ok(entry) = serde_json::from_slice::<Value>(&line) else { return Ok(None); };
            return Ok(((entry["isSidechain"] == true) == sidechain && valid_checkpoint(&entry, count, tool_context)).then_some(offset));
        }
        end = start;
    }
    Ok(None)
}

pub(crate) async fn inspect_media_version(path: &Path) -> Result<bool> {
    Ok(read_history(path, None, &crate::harness::baseline(), Replay::Inspect).await?.media_versioned)
}

pub async fn read_report(path: &Path, anchor: Option<&str>) -> Result<ReadReport> {
    read_report_with_harness(path, anchor, &crate::harness::baseline()).await
}

pub async fn read_report_with_harness(
    path: &Path,
    anchor: Option<&str>,
    harness: &ResolvedHarness,
) -> Result<ReadReport> {
    read_history(path, anchor, harness, Replay::Active).await
}

// Only a fresh, exclusively created fork directory may be rolled back. An
// anchored resume can share the source directory and must never own its cleanup.
pub(crate) struct PendingFork(Option<ForkDirectories>);

struct ForkDirectories {
    journal: PathBuf,
    session: std::fs::File,
    media: std::fs::File,
}

impl PendingFork {
    async fn reserve(journal: &Path) -> Result<Self> {
        let journal = journal.to_owned();
        tokio::task::spawn_blocking(move || -> Result<Self> {
            let directory = journal.with_extension("");
            let mut builder = std::fs::DirBuilder::new();
            let mut open = std::fs::OpenOptions::new();
            open.read(true);
            #[cfg(unix)] {
                use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
                builder.mode(0o700);
                open.custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW);
            }
            #[cfg(windows)] {
                use std::os::windows::fs::OpenOptionsExt;
                use windows_sys::Win32::Storage::FileSystem::*;
                open.share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
                    .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
            }
            if journal.try_exists()? { return Err(resume_error("incomplete")); }
            builder.create(&directory)?;
            let session = open.open(&directory)?;
            let media = directory.join("media");
            builder.create(&media)?;
            let media = open.open(media)?;
            Ok(Self(Some(ForkDirectories { journal, session, media })))
        }).await.map_err(|_| resume_error("incomplete"))?
    }

    pub(crate) fn published(mut self) { self.0 = None; }
}

impl ForkDirectories {
    fn rollback(self) -> std::io::Result<()> {
        let root = self.journal.with_extension("");
        let media = root.join("media");
        let check = |path: &Path, handle: &std::fs::File| -> std::io::Result<()> {
            let path = path.symlink_metadata()?;
            if !path.is_dir() { return Err(std::io::ErrorKind::InvalidData.into()); }
            #[cfg(unix)] {
                use std::os::unix::fs::MetadataExt;
                let pinned = handle.metadata()?;
                if path.dev() != pinned.dev() || path.ino() != pinned.ino() {
                    return Err(std::io::ErrorKind::InvalidData.into());
                }
            }
            #[cfg(windows)] {
                // Delete sharing is denied for the lifetime of both pins.
                use std::os::windows::fs::MetadataExt;
                if handle.metadata()?.file_attributes() & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                    return Err(std::io::ErrorKind::InvalidData.into());
                }
            }
            Ok(())
        };
        if self.journal.try_exists()? { return Ok(()); }
        check(&root, &self.session)?;
        check(&media, &self.media)?;
        for entry in std::fs::read_dir(&media)? {
            let entry = entry?;
            let name = entry.file_name();
            let bytes = name.as_encoded_bytes();
            if !entry.file_type()?.is_file() || bytes.len() != 64
                || !bytes.iter().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')) {
                return Err(std::io::ErrorKind::InvalidData.into());
            }
            #[cfg(unix)] {
                use std::os::fd::AsRawFd;
                let name = std::ffi::CString::new(bytes)?;
                // A directory replacement cannot redirect descriptor-relative removal.
                if unsafe { libc::unlinkat(self.media.as_raw_fd(), name.as_ptr(), 0) } != 0 {
                    return Err(std::io::Error::last_os_error());
                }
            }
            #[cfg(windows)]
            std::fs::remove_file(entry.path())?;
        }
        check(&root, &self.session)?;
        check(&media, &self.media)?;
        drop(self.media);
        std::fs::remove_dir(media)?;
        check(&root, &self.session)?;
        drop(self.session);
        std::fs::remove_dir(root)
    }
}

impl Drop for PendingFork {
    fn drop(&mut self) {
        let Some(owned) = self.0.take() else { return; };
        tokio::task::spawn_blocking(move || {
            if let Err(error) = owned.rollback() {
                tracing::warn!(kind=?error.kind(), "Could not safely roll back unpublished fork media");
            }
        });
    }
}

pub(crate) enum Replay<'a> {
    Inspect,
    Active,
    Boundary {
        destination: &'a Path,
        cancel: &'a tokio_util::sync::CancellationToken,
        pending_fork: &'a mut Option<PendingFork>,
    },
}

// A durable branch cannot substitute replay notices for the original media.
// Only reread inline records that survive checkpoint selection.
struct InlineLine {
    start: u64,
    len: usize,
    first_record: usize,
    digest: [u8; 32],
}

async fn inherit_media(
    file: &mut File, path: &Path, destination: &Path, cancel: &tokio_util::sync::CancellationToken,
    records: &mut VecDeque<Record>, inline: Vec<InlineLine>, harness: &ResolvedHarness,
) -> Result<bool> {
    use sha2::{Digest, Sha256};
    let mut stored = false;
    for record in records.iter_mut() {
        if cancel.is_cancelled() { return Err(Error::cancelled()); }
        if !media::blocks(std::slice::from_mut(&mut record.message)).iter().any(|block| block["source"]["type"] == "journal_asset") { continue; }
        let mut entry = json!({"mediaVersion":1});
        entry["message"] = record.message.take();
        media::copy_record_media(path, destination, &mut entry, cancel).await?;
        record.message = entry["message"].take();
        stored = true;
    }
    for line in inline {
        if cancel.is_cancelled() { return Err(Error::cancelled()); }
        file.seek(std::io::SeekFrom::Start(line.start)).await?;
        let mut raw = vec![0; line.len];
        file.read_exact(&mut raw).await?;
        if Sha256::digest(&raw)[..] != line.digest { return Err(resume_error("incomplete")); }
        let mut entry: Value = serde_json::from_slice(&raw).map_err(|_| resume_error("incomplete"))?;
        drop(raw);
        if cancel.is_cancelled() { return Err(Error::cancelled()); }
        if entry.get("mediaVersion").is_none() {
            // Repair before the branch becomes versioned so it can itself be forked.
            let messages = if entry["type"] == "compact_checkpoint" {
                entry["messages"].as_array_mut().unwrap().as_mut_slice()
            } else { std::slice::from_mut(&mut entry["message"]) };
            for block in media::blocks(messages) {
                if block["type"] == "image" && block["source"]["type"] == "base64"
                    && block["source"]["data"].as_str().is_none_or(|data| data.trim().is_empty())
                {
                    let mut notice = json!({"type":"text","text":harness.text(TextId::ContextImagesEmpty)});
                    if let Some(cache) = block.get_mut("cache_control") { notice["cache_control"] = cache.take(); }
                    *block = notice;
                }
            }
        }
        stored |= media::persist_inherited(destination, &mut entry).await?;
        let original = if entry["type"] == "compact_checkpoint" {
            entry["messages"].as_array_mut().unwrap().as_mut_slice()
        } else { std::slice::from_mut(&mut entry["message"]) };
        for (index, message) in original.iter_mut().enumerate() {
            let target = &mut records[line.first_record + index].message;
            target["content"] = message["content"].take();
        }
    }
    Ok(stored)
}

pub(crate) async fn replay_boundary(path: &Path, messages: &mut [Value]) -> Result<()> {
    media::replay(path, messages).await
}

pub(crate) async fn read_history(path: &Path, anchor: Option<&str>, harness: &ResolvedHarness, replay: Replay<'_>) -> Result<ReadReport> {
    let hydrate = matches!(replay, Replay::Active);
    let log_unsupported = |error: &Error| {
        if error.code == UNSUPPORTED_MEDIA_VERSION {
            tracing::warn!(code=%error.code, anchored=anchor.is_some(), "Transcript recovery requires a newer media reader");
        }
    };
    let mut media_versioned = false;
    let mut file = File::open(path).await.map_err(|error| {
        resume_error(if error.kind() == std::io::ErrorKind::NotFound {
            "missing"
        } else {
            "unreadable"
        })
    })?;
    let size = file.metadata().await?.len();
    let floor = if anchor.is_none() { size.saturating_sub(MAX_RESTORE_SCAN) } else { 0 };
    let mut start = floor;
    let mut tool_context = false;
    let mut sidechain: Option<bool> = None;
    if anchor.is_none() && size > SCAN_CHUNK as u64 {
        let mut prefix = vec![0; 64 * 1024];
        let count = file.read(&mut prefix).await?;
        let first = prefix[..count]
            .split(|byte| *byte == b'\n')
            .next()
            .unwrap_or(&[]);
        media::check_version_prefix(first).inspect_err(log_unsupported)?;
        tool_context = first.starts_with(b"{\"toolContextVersion\":")
            || first.starts_with(b"{\"mediaVersion\":1,\"toolContextVersion\":");
        if let Ok(first) = serde_json::from_slice::<Value>(first) {
            media::check_version(&first).inspect_err(log_unsupported)?;
            media_versioned |= first.get("mediaVersion").is_some();
            if matches!(first["type"].as_str(), Some("agent_task" | "user" | "assistant" | "compact_checkpoint")) {
                sidechain = Some(first["type"] == "agent_task" || first["isSidechain"] == true);
            }
            tool_context |= first["message"].get("toolContext").is_some()
                || first["checkpointVersion"].as_f64() == Some(2.0);
        }
        if let Some(scope) = sidechain {
            start = checkpoint_offset(&mut file, size, floor, scope, tool_context).await?.unwrap_or(floor);
        }
        if start == 0 {
            sidechain = None;
            tool_context = false;
        } else if sidechain.is_none() {
            sidechain = Some(false);
        }
    }
    file.seek(std::io::SeekFrom::Start(start)).await?;
    let mut reader = BufReader::with_capacity(SCAN_CHUNK.min(size as usize).max(8192), file.take(size - start));
    let mut omitted = usize::from(start > 0);
    if start > 0 && start == floor {
        let mut discarded = Vec::new();
        loop {
            discarded.clear();
            let mut chunk = (&mut reader).take(64 * 1024);
            if chunk.read_until(b'\n', &mut discarded).await? == 0 || discarded.ends_with(b"\n") {
                break;
            }
        }
    }
    let mut records = VecDeque::<Record>::new();
    let mut inline = media::InlineWindow::default();
    let mut inherited_lines = Vec::new();
    let (mut bytes, mut damaged, mut anchor_found) = (0usize, 0usize, anchor.is_none());
    let mut tool_context_damaged = false;
    let mut empty_history = false;
    loop {
        let mut line = Vec::new();
        let mut bounded = (&mut reader).take(MAX_LINE_BYTES + 1);
        let count = bounded.read_until(b'\n', &mut line).await?;
        if count == 0 {
            break;
        }
        media::check_version_prefix(&line).inspect_err(log_unsupported)?;
        if count as u64 > MAX_LINE_BYTES {
            omitted += 1;
            if !line.ends_with(b"\n") {
                loop {
                    line.clear();
                    let mut bounded = (&mut reader).take(MAX_LINE_BYTES);
                    if bounded.read_until(b'\n', &mut line).await? == 0 || line.ends_with(b"\n") {
                        break;
                    }
                }
            }
            continue;
        }
        let mut entry: Value = match serde_json::from_slice(&line) {
            Ok(entry) => entry,
            Err(_) => {
                damaged += 1;
                if line.starts_with(b"{\"toolContextVersion\":") || line.starts_with(b"{\"mediaVersion\":1,\"toolContextVersion\":") {
                    tool_context = true;
                    tool_context_damaged = true;
                }
                continue;
            }
        };
        if let Err(error) = media::validate(&mut entry).inspect_err(log_unsupported) {
            if entry["mediaVersion"].as_f64() == Some(1.0) && error.code == "INVALID_MEDIA_RECORD" {
                tracing::warn!("Malformed versioned media reference prevents session recovery");
                return Err(resume_error("incomplete"));
            }
            return Err(error);
        }
        media_versioned |= entry.get("mediaVersion").is_some();
        if sidechain.is_some_and(|value| value != (entry["isSidechain"] == true)) {
            continue;
        }
        if let Replay::Boundary { cancel, .. } = &replay {
            if cancel.is_cancelled() { return Err(Error::cancelled()); }
        }
        let remember_inline = |lines: &mut Vec<InlineLine>, messages: &mut [Value], first_record: usize| {
            use sha2::{Digest, Sha256};
            if matches!(replay, Replay::Boundary { .. }) && media::blocks(messages).iter().any(|block| block["source"]["type"] == "base64") {
                lines.push(InlineLine {
                    start: size - reader.get_ref().limit() - reader.buffer().len() as u64 - count as u64,
                    len: count, first_record, digest: Sha256::digest(&line).into(),
                });
            }
        };
        let anchored = anchor.is_some_and(|anchor| entry["uuid"].as_str() == Some(anchor));
        anchor_found |= anchored;
        if entry.get("toolContextVersion").is_some()
            && ![
                "user",
                "assistant",
                "assistant_metadata",
                "compact_checkpoint",
            ]
            .contains(&entry["type"].as_str().unwrap_or(""))
        {
            tool_context = true;
            tool_context_damaged = true;
            damaged += 1;
            if anchored {
                break;
            }
            continue;
        }
        match entry["type"].as_str().unwrap_or("") {
            "empty_history" => empty_history = true,
            "user" | "assistant" | "compact_checkpoint" => empty_history = false,
            "system" if entry["subtype"] == "compact_boundary" => empty_history = false,
            _ => {}
        }
        if entry["type"] == "compact_checkpoint" {
            let new_format = entry["checkpointVersion"].as_f64() != Some(1.0);
            if !valid_checkpoint(&entry, count, tool_context) {
                damaged += 1;
                tool_context_damaged |= new_format || tool_context;
            } else {
                tool_context = entry["checkpointVersion"].as_f64() == Some(2.0);
                tool_context_damaged = false;
                records.clear();
                inherited_lines.clear();
                inline = media::InlineWindow::default();
                bytes = 0;
                omitted = 0;
                damaged = 0;
                sidechain.get_or_insert(entry["isSidechain"] == true);
                let selected = entry["messages"].as_array_mut().unwrap();
                remember_inline(&mut inherited_lines, selected, 0);
                for mut message in selected.drain(..) {
                    inline.retain(&mut message, hydrate);
                    let size = retained_bytes(&message) + size_of::<Record>();
                    bytes += size;
                    records.push_back(Record {
                        message,
                        bytes: size,
                        reply: None,
                        attached: false,
                        checkpoint: true,
                    });
                }
            }
        } else if entry["type"] == "system" && entry["subtype"] == "compact_boundary" {
            if tool_context {
                damaged += 1;
                tool_context_damaged = true;
            } else {
                records.clear();
                inherited_lines.clear();
                inline = media::InlineWindow::default();
                bytes = 0;
                omitted = 0;
                damaged = 0;
            }
        } else if ["user", "assistant"].contains(&entry["type"].as_str().unwrap_or(""))
            && valid_message(&entry["message"])
        {
            if entry.get("toolContextVersion").is_some()
                || entry["message"].get("toolContext").is_some()
            {
                tool_context = true;
                let requires = entry["message"].get("toolContext").is_some()
                    || entry["toolContextRecord"] != false;
                if entry
                    .get("toolContextVersion")
                    .is_some_and(|version| ![Some(1.0), Some(2.0)].contains(&version.as_f64()))
                    || entry
                        .get("toolContextRecord")
                        .is_some_and(|flag| !flag.is_boolean())
                    || (requires && !valid_record(&entry["message"]["toolContext"]))
                {
                    damaged += 1;
                    tool_context_damaged = true;
                    if anchored {
                        break;
                    }
                    continue;
                }
            }
            sidechain.get_or_insert(entry["isSidechain"] == true);
            let mut message = json!({"role":entry["message"]["role"]});
            message["content"] = entry["message"]["content"].take();
            for key in ["toolContext", "isMeta"] {
                if let Some(value) = entry["message"].get(key) {
                    message[key] = value.clone();
                }
            }
            let reply = if message["role"] == "assistant" {
                let local = entry["responseUuid"].as_str().filter(|s| !s.is_empty());
                let provider = entry["message"]["id"].as_str().filter(|s| !s.is_empty());
                local.or(provider).map(|id| {
                    stringify(&json!([
                        if local.is_some() {
                            "response"
                        } else {
                            "message"
                        },
                        id,
                        entry["sessionId"],
                        entry["parent_tool_use_id"]
                    ]))
                })
            } else {
                None
            };
            let attached = message["role"] == "user"
                && (entry["isMeta"] == true
                    || message["content"].as_array().is_some_and(|blocks| {
                        !blocks.is_empty()
                            && blocks.iter().all(|block| block["type"] == "tool_result")
                    }));
            if omitted == 0 { remember_inline(&mut inherited_lines, std::slice::from_mut(&mut message), records.len()); }
            inline.retain(&mut message, hydrate);
            let size = retained_bytes(&message) + size_of::<Record>() + reply.as_ref().map_or(0, String::capacity);
            records.push_back(Record {
                message,
                bytes: size,
                reply,
                attached,
                checkpoint: false,
            });
            bytes += size;
        } else if ["user", "assistant"].contains(&entry["type"].as_str().unwrap_or(""))
            && (entry.get("toolContextVersion").is_some()
                || entry["message"].get("toolContext").is_some())
        {
            tool_context = true;
            tool_context_damaged = true;
            damaged += 1;
        }
        while bytes > MAX_HISTORY_BYTES {
            bytes -= records.pop_front().unwrap().bytes;
            omitted += 1;
        }
        if anchored {
            break;
        }
    }
    if let Replay::Boundary { destination, cancel, pending_fork } = replay {
        if damaged == 0 && omitted == 0 && anchor_found && (media_versioned || !inherited_lines.is_empty()) {
            if path != destination { *pending_fork = Some(PendingFork::reserve(destination).await?); }
            let mut file = reader.into_inner().into_inner();
            media_versioned |= inherit_media(&mut file, path, destination, cancel, &mut records, inherited_lines, harness).await.map_err(|error| {
                if cancel.is_cancelled() { return Error::cancelled(); }
                tracing::warn!(code=%error.code, "Could not preserve media at the selected session boundary");
                resume_error("incomplete")
            })?;
        }
    }
    if hydrate { inline.restore(records.iter_mut().map(|record| &mut record.message)); }
    let mut messages = match group_records(records) {
        Ok(messages) => messages,
        Err(error) => {
            tracing::warn!(code=%error.code,"Tool context history records could not be grouped");
            damaged += 1;
            tool_context_damaged = true;
            Vec::new()
        }
    };
    if tool_context
        && (damaged > 0 || omitted > 0 || !read_snapshot(&messages).is_ok_and(|snapshot| snapshot.is_some()))
    {
        tool_context_damaged = true;
    }
    if omitted > 0 {
        messages.insert(0, json!({"role":"user","content":harness.text(TextId::ContextHistoryBoundedOmission)}));
    }
    if damaged > 0 || omitted > 0 {
        tracing::warn!(
            damaged,
            omitted,
            "History restored with bounded or incomplete records"
        );
    }
    if hydrate && media_versioned && !tool_context_damaged && anchor_found {
        media::replay(path, &mut messages).await?;
    }
    let empty_history = empty_history && messages.is_empty() && damaged == 0;
    Ok(ReadReport {
        messages,
        media_versioned,
        damaged,
        omitted,
        anchor_found,
        tool_context,
        tool_context_damaged,
        empty_history,
    })
}

fn valid_message(value: &Value) -> bool {
    ["user", "assistant"].contains(&value["role"].as_str().unwrap_or(""))
        && (value["content"].is_string()
            || value["content"].as_array().is_some_and(|blocks| {
                blocks
                    .iter()
                    .all(|block| block.is_object() && block["type"].is_string())
            }))
        && value.get("toolContext").is_none_or(valid_record)
}

fn blocks(content: Value) -> Vec<Value> {
    match content {
        Value::Array(blocks) => blocks,
        Value::String(text) if !text.is_empty() => vec![json!({"type":"text","text":text})],
        _ => Vec::new(),
    }
}

fn group_records(records: VecDeque<Record>) -> Result<Vec<Value>> {
    let mut messages: Vec<Value> = Vec::new();
    let mut open: Option<(String, usize, Option<usize>)> = None;
    for mut record in records {
        if record.checkpoint {
            messages.push(record.message);
            open = None;
            continue;
        }
        if record.message["role"] == "assistant" {
            if let Some((key, reply, results)) = &open {
                if record.reply.as_ref() == Some(key)
                    && (messages.len() - 1 == *reply || Some(messages.len() - 1) == *results)
                {
                    messages[*reply]["content"]
                        .as_array_mut()
                        .unwrap()
                        .extend(blocks(record.message["content"].take()));
                    if let Some(metadata) = merge(
                        messages[*reply].get("toolContext"),
                        record.message.get("toolContext"),
                    )? {
                        messages[*reply]["toolContext"] = metadata;
                    }
                    continue;
                }
            }
            if record.reply.is_some() && record.message["content"].is_array() {
                open = Some((record.reply.unwrap(), messages.len(), None));
            } else {
                open = None;
            }
            messages.push(record.message);
        } else {
            if let Some((_, reply, results)) = &mut open {
                if record.attached
                    && record.message["isMeta"] != true
                    && record.message["toolContext"].get("baseline").is_none()
                    && (messages.len() - 1 == *reply || Some(messages.len() - 1) == *results)
                {
                    let result = *results.get_or_insert_with(|| {
                        let index = messages.len();
                        messages.push(json!({"role":"user","content":[]}));
                        index
                    });
                    messages[result]["content"]
                        .as_array_mut()
                        .unwrap()
                        .extend(blocks(record.message["content"].take()));
                    if let Some(metadata) = merge(
                        messages[result].get("toolContext"),
                        record.message.get("toolContext"),
                    )? {
                        messages[result]["toolContext"] = metadata;
                    }
                    continue;
                }
            }
            messages.push(record.message);
            open = None;
        }
    }
    for message in &mut messages {
        if message["role"] == "user" {
            if let Some(content) = message["content"].as_array_mut() {
                content.sort_by_key(|block| block["type"] != "tool_result");
            }
        }
    }
    Ok(messages)
}

pub async fn read_session_tool_context_mode(session_id: &str, options: Value) -> Result<String> {
    if trim_js(session_id).is_empty()
        || options["cwd"]
            .as_str()
            .is_none_or(|cwd| trim_js(cwd).is_empty())
        || options["resumeSessionAt"] == ""
    {
        return Err(Error::new("INVALID_ARGUMENT", "Session context inspection requires a session ID, working directory and nonempty optional anchor").with_details(json!({"name":"TypeError"})));
    }
    let report = read_history(
        &transcript_path(session_id, &options),
        options["resumeSessionAt"].as_str(),
        &crate::harness::baseline(), Replay::Inspect,
    )
    .await?;
    if !report.anchor_found || report.damaged > 0 || report.omitted > 0 || report.tool_context_damaged {
        return Err(resume_error("incomplete"));
    }
    if report.messages.is_empty() && !report.empty_history {
        return Err(resume_error("unreadable"));
    }
    // An empty recorded history holds no legacy records; resuming it adopts discovery like a new session.
    Ok(if report.tool_context || report.empty_history {
        "deferred"
    } else {
        "full"
    }
    .into())
}

#[cfg(test)]
mod tests;
