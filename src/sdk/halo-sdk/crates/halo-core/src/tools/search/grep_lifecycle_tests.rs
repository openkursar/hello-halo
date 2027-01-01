use super::*;
use crate::processes::OwnedProcesses;
use std::{sync::Arc, time::Duration};
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

fn context() -> ToolContext {
    ToolContext {
        session_id: "grep-lifecycle".into(),
        tool_use_id: "grep".into(),
        cwd: std::env::temp_dir().to_string_lossy().into_owned(),
        current_turn: 0,
        env: serde_json::json!({}),
        cancellation: CancellationToken::new(),
        harness: crate::harness::baseline(),
    }
}

// Re-enter just this test to get a real sleeping child without shell or PATH dependencies.
#[test]
fn stalled_search() {
    if std::env::var_os("HALO_GREP_STALLED_CHILD").is_some() {
        println!("ready");
        println!("partial match{}", "x".repeat(200_000));
        std::thread::sleep(Duration::from_secs(30));
    }
}

async fn child(owner: &Arc<OwnedProcesses>, ctx: &ToolContext) -> Ripgrep {
    let mut cmd = Command::new(std::env::current_exe().unwrap());
    cmd.args([
        "--exact",
        "tools::search::grep_lifecycle_tests::stalled_search",
        "--nocapture",
    ])
    .env("HALO_GREP_STALLED_CHILD", "1")
    .stdin(Stdio::null());
    let mut child = spawn_ripgrep(cmd, owner, &ctx.cancellation, None)
        .await
        .unwrap()
        .unwrap();
    let mut prefix = Vec::new();
    timeout(Duration::from_secs(5), async {
        while !prefix.ends_with(b"ready\n") {
            prefix.push(child.stdout.read_u8().await.unwrap());
        }
    })
    .await
    .expect("fixture must write to the pipe before the lifecycle check");
    child
}

#[tokio::test]
async fn deadline_reaps_only_the_expired_search_and_discards_partial_output() {
    let owner = Arc::new(OwnedProcesses::default());
    let ctx = context();
    let stalled = child(&owner, &ctx).await;
    let concurrent = child(&owner, &ctx).await;
    assert_eq!(owner.count(), 2);
    let error = timeout(
        Duration::from_secs(5),
        stalled.capture(&ctx, Duration::from_millis(40), 0),
    )
    .await
    .expect("search must not wait for the sleeper")
    .err()
    .expect("partial output must not turn a timeout into success");
    assert_eq!(
        error,
        failure(
            ctx.harness
                .render(TextId::ToolsGrepTimeout, &[("seconds", "0.04")])
        )
    );
    assert!(error["content"].as_str().unwrap().ends_with("Narrow the path or pattern before retrying."));
    assert!(error.get("__haloSdkNativeOutput").is_none());
    assert_eq!(owner.count(), 1);

    let cancel = ctx.cancellation.clone();
    let (result, ()) = timeout(Duration::from_secs(5), async {
        tokio::join!(concurrent.capture(&ctx, GREP_TIMEOUT, usize::MAX), async {
            tokio::task::yield_now().await;
            cancel.cancel();
        })
    })
    .await
    .expect("cancellation must not wait for the production deadline");
    assert_eq!(
        result.err(),
        Some(failure(ctx.harness.text(TextId::ToolsGrepAborted)))
    );
    assert_eq!(owner.count(), 0);
}

#[cfg(unix)]
#[tokio::test]
async fn an_exited_wrapper_stays_owned_while_a_descendant_holds_stderr() {
    let ctx = context();
    let owner = Arc::new(OwnedProcesses::default());
    let mut cmd = Command::new("/bin/sh");
    cmd.args(["-c", "sleep 10 >/dev/null & exit 0"]);
    let mut child = spawn_ripgrep(cmd, &owner, &ctx.cancellation, None)
        .await
        .unwrap()
        .unwrap();
    let mut bytes = Vec::new();
    timeout(Duration::from_secs(2), child.stdout.read_to_end(&mut bytes))
        .await
        .expect("the wrapper must close stdout")
        .unwrap();
    let mut pending = Box::pin(child.capture(&ctx, GREP_TIMEOUT, 0));
    assert!(timeout(Duration::from_millis(100), &mut pending)
        .await
        .is_err());
    assert_eq!(owner.count(), 1, "stderr still needs process group cleanup");
    ctx.cancellation.cancel();
    let result = timeout(Duration::from_secs(3), pending).await.unwrap();
    assert_eq!(
        result.err(),
        Some(failure(ctx.harness.text(TextId::ToolsGrepAborted)))
    );
    assert_eq!(owner.count(), 0);
}

#[cfg(unix)]
#[tokio::test]
async fn closing_a_dropped_search_closes_the_inherited_pipe_too() {
    let owner = Arc::new(OwnedProcesses::default());
    let mut cmd = Command::new("/bin/sh");
    cmd.args(["-c", "sleep 10 >/dev/null & exit 0"]);
    let mut search = spawn_ripgrep(cmd, &owner, &CancellationToken::new(), None)
        .await
        .unwrap()
        .unwrap();
    let mut output = Vec::new();
    timeout(
        Duration::from_secs(2),
        search.stdout.read_to_end(&mut output),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(timeout(
        Duration::from_millis(50),
        search.stderr.read_to_end(&mut output)
    )
    .await
    .is_err());
    drop(search.process);
    timeout(Duration::from_secs(3), owner.wait_all())
        .await
        .unwrap()
        .unwrap();
    timeout(
        Duration::from_secs(2),
        search.stderr.read_to_end(&mut output),
    )
    .await
    .expect("wrapper exit must not leave its descendant holding stderr")
    .unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn a_retargeted_search_root_is_rejected_before_spawn() {
    use std::{fs, os::unix::fs::symlink};
    let root = std::env::temp_dir().join(format!("grep-root-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&root).unwrap();
    let link = root.join("search");
    let denied = root.join("denied");
    fs::create_dir(&denied).unwrap();
    symlink(&root, &link).unwrap();
    let checked = CheckedRoot {
        path: link.clone(),
        expected: fs::canonicalize(&link).unwrap(),
        directory: true,
    };
    fs::remove_file(&link).unwrap();
    symlink(&denied, &link).unwrap();
    let owner = Arc::new(OwnedProcesses::default());
    let cmd = Command::new(root.join("missing-executable"));
    let result = spawn_ripgrep(cmd, &owner, &CancellationToken::new(), Some(checked)).await;
    fs::remove_dir_all(&root).unwrap();
    let error = result.unwrap().err().expect("must not launch a new target");
    assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
    assert_eq!(owner.count(), 0);
}

#[tokio::test]
async fn dropping_execution_without_polling_cancellation_retires_the_child() {
    let owner = Arc::new(OwnedProcesses::default());
    let ctx = context();
    let mut pending = Box::pin(child(&owner, &ctx).await.capture(&ctx, GREP_TIMEOUT, 0));
    assert!(futures::poll!(pending.as_mut()).is_pending());
    assert_eq!(owner.count(), 1);
    drop(pending);
    timeout(Duration::from_secs(5), owner.wait_all())
        .await
        .expect("dropped search must not keep the owner alive")
        .unwrap();
    assert_eq!(owner.count(), 0);
}
