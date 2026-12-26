use super::{execute, path};
use crate::history::assets;
use serde_json::{json, Value};
use std::{fs, path::PathBuf};
use tokio_util::sync::CancellationToken;

struct Store(PathBuf);

impl Drop for Store {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

impl Store {
    fn new() -> (Self, Value) {
        let root = std::env::temp_dir().join(format!("halo-fork-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let options = json!({"cwd":"/project","env":{"FIXTURE_STORE":root},"conventions":{"configDirEnv":"FIXTURE_STORE"}});
        (Self(root), options)
    }
}

fn image(digest: &str) -> Value {
    json!({"type":"image","source":{"type":"journal_asset","media_type":"image/png","sha256":digest,"bytes":3}})
}

#[tokio::test]
async fn anchored_fork_keeps_only_its_own_visible_and_checkpoint_media() {
    let (_store, mut options) = Store::new();
    let source = path("source", &options);
    let first = assets::store(&source, b"abc").await.unwrap();
    let second = assets::store(&source, b"def").await.unwrap();
    let later = assets::store(&source, b"ghi").await.unwrap();
    let checkpoint = json!({"type":"compact_checkpoint","checkpointVersion":1,"mediaVersion":1,"messages":[{"role":"user","content":[image(&first)]}]});
    let result = json!({"type":"tool_result","tool_use_id":"read","content":[image(&second)]});
    let record = json!({"type":"user","mediaVersion":1,"uuid":"end","message":{"role":"user","content":[result]}});
    let tail = json!({"type":"user","mediaVersion":1,"message":{"role":"user","content":[image(&later)]}});
    fs::write(&source, format!("{checkpoint}\n{record}\n{tail}\n")).unwrap();
    let token = CancellationToken::new();
    options["upToMessageId"] = json!("end");
    let payload = json!({"sessionId":"source"});
    let fork = execute("forkSession", &options, &payload, &token)
        .await
        .unwrap();
    let destination = path(fork["sessionId"].as_str().unwrap(), &options);
    fs::remove_dir_all(assets::directory(&source)).unwrap();
    assert_eq!(assets::load(&destination, &first, 3).await.unwrap(), b"abc");
    assert!(!assets::directory(&destination).join(later).exists());
    let page = execute("getSessionMessages", &options, &fork, &token)
        .await
        .unwrap();
    assert_eq!(page.as_array().unwrap().len(), 1);
    assert_eq!(
        page[0]["message"]["content"][0]["content"][0]["source"],
        json!({"type":"base64","media_type":"image/png","data":"ZGVm"})
    );
    assert!(!page.to_string().contains("mediaVersion"));
}

#[tokio::test]
async fn unavailable_media_is_local_to_the_requested_page_and_rolls_back_a_fork() {
    let (_store, mut options) = Store::new();
    let source = path("source", &options);
    let digest = assets::store(&source, b"abc").await.unwrap();
    let first = json!({"type":"user","mediaVersion":1,"message":{"role":"user","content":[image(&digest)]}});
    let missing = json!({"type":"user","mediaVersion":1,"message":{"role":"user","content":[image(&"0".repeat(64))]}});
    let last = json!({"type":"user","mediaVersion":1,"message":{"role":"user","content":"last"}});
    fs::write(&source, format!("{first}\n{missing}\n{last}\n")).unwrap();
    let token = CancellationToken::new();
    let payload = json!({"sessionId":"source"});
    options["limit"] = json!(1);
    for offset in [0, 2] {
        options["offset"] = json!(offset);
        let page = execute("getSessionMessages", &options, &payload, &token)
            .await
            .unwrap();
        assert_eq!(page.as_array().unwrap().len(), 1);
    }
    options["offset"] = json!(1);
    assert!(execute("getSessionMessages", &options, &payload, &token)
        .await
        .is_err());
    assert!(execute("forkSession", &options, &payload, &token)
        .await
        .is_err());
    assert_eq!(fs::read_dir(source.parent().unwrap()).unwrap().count(), 2);
    assert_eq!(assets::load(&source, &digest, 3).await.unwrap(), b"abc");
}

#[tokio::test]
async fn one_oversized_message_can_be_read_in_parts_even_after_one_asset_is_lost() {
    let (_store, mut options) = Store::new();
    let token = CancellationToken::new();
    let payload = json!({"sessionId":"source"});
    let path = path("source", &options);
    let size = 3 * 1024 * 1024;
    let digest = assets::store(&path, &vec![0; size]).await.unwrap();
    let mut large = image(&digest);
    large["source"]["bytes"] = json!(size);
    // The second record fits alone. Refuse the combined page before opening its missing files.
    let earlier = json!({"type":"user","mediaVersion":1,"message":{"role":"user","content":[large]}});
    let mut missing = large.clone();
    missing["source"]["sha256"] = json!("0".repeat(64));
    let multiple = json!({"type":"user","mediaVersion":1,"message":{"role":"user","content":vec![missing; 15]}});
    fs::write(&path, format!("{earlier}\n{multiple}\n")).unwrap();
    let error = execute("getSessionMessages", &options, &payload, &token).await.unwrap_err();
    assert_eq!(error.code, "HISTORY_PAGE_RANGE");

    let mut blocks = vec![large; 16];
    blocks.push(json!({"type":"audio","source":{"type":"base64","data":"YWJj"}}));
    let first = json!({"type":"user","message":{"role":"user","content":"before"}});
    let record = json!({"type":"user","uuid":"large","mediaVersion":1,"message":{"role":"user","content":blocks}});
    fs::write(&path, format!("{first}\n{record}\n")).unwrap();
    let error = execute("getSessionMessages", &options, &payload, &token).await.unwrap_err();
    assert_eq!(error.code, "HISTORY_MESSAGE_RANGE");
    assert_eq!(error.details.unwrap(), json!({"name":"RangeError","offset":1,"mediaBlockCount":17}));
    options["offset"] = json!(1);
    options["limit"] = json!(1);
    options["mediaBlock"] = json!(15);
    let page = execute("getSessionMessages", &options, &payload, &token).await.unwrap();
    assert_eq!(page[0]["mediaBlockCount"], 17);
    let parts = &page[0]["message"]["content"];
    assert_eq!(parts[0]["source"]["type"], "omitted");
    assert_eq!(parts[15]["source"]["data"].as_str().unwrap().len(), 4 * 1024 * 1024);
    assert_eq!(parts[16]["source"], json!({"type":"omitted"}));
    fs::remove_file(assets::directory(&path).join(&digest)).unwrap();
    let error = execute("getSessionMessages", &options, &payload, &token).await.unwrap_err();
    assert_eq!(error.code, "MEDIA_UNAVAILABLE");
    options["mediaBlock"] = json!(16);
    let page = execute("getSessionMessages", &options, &payload, &token).await.unwrap();
    assert_eq!(page[0]["message"]["content"][16]["source"]["data"], "YWJj");
    assert!(!page.to_string().contains(&digest));
    assert!(!page.to_string().contains("journal_asset"));
}

#[tokio::test]
async fn archive_selection_tracks_nested_and_inline_media_without_resolving_neighbors() {
    let (_store, mut options) = Store::new();
    let token = CancellationToken::new();
    let payload = json!({"sessionId":"source","agentId":"reader"});
    let path = super::archive_directory("source", &options).join("agent-reader.jsonl");
    let digest = assets::store(&path, b"abc").await.unwrap();
    let nested = json!({"type":"tool_result","content":[{"type":"text","text":"kept"},image(&digest)]});
    let url = json!({"type":"image","source":{"type":"url","url":"https://example.org/image"}});
    let audio = json!({"type":"audio","source":{"type":"base64","data":"ZGVm"}});
    let record = json!({"type":"user","mediaVersion":1,"message":{"role":"user","content":[url,audio,nested]}});
    fs::write(&path, format!("{record}\n")).unwrap();
    let operation = "getArchivedRecordMessages";
    options["limit"] = json!(1);
    options["mediaBlock"] = json!("omit");
    let page = execute(operation, &options, &payload, &token).await.unwrap();
    assert_eq!(page[0]["mediaBlockCount"], 2);
    let parts = &page[0]["message"]["content"];
    assert_eq!(parts[0], url);
    assert_eq!(parts[1]["source"], json!({"type":"omitted"}));
    assert_eq!(parts[2]["content"][0]["text"], "kept");
    assert_eq!(parts[2]["content"][1]["source"], json!({"type":"omitted","media_type":"image/png"}));
    options["mediaBlock"] = json!(1);
    let page = execute(operation, &options, &payload, &token).await.unwrap();
    assert_eq!(page[0]["message"]["content"][2]["content"][1]["source"]["data"], "YWJj");
    for selector in [json!(-1), json!(2), json!(0.5), json!("0"), json!(false), Value::Null] {
        options["mediaBlock"] = selector;
        let error = execute(operation, &options, &payload, &token).await.unwrap_err();
        assert_eq!(error.code, "HISTORY_MEDIA_RANGE");
    }
    options["limit"] = json!(2);
    options["mediaBlock"] = json!(0);
    let error = execute(operation, &options, &payload, &token).await.unwrap_err();
    assert_eq!(error.code, "HISTORY_MEDIA_RANGE");
}

#[tokio::test]
async fn archive_pages_refuse_a_truncated_future_media_record() {
    let (_store, options) = Store::new();
    let path = super::archive_directory("source", &options).join("agent-reader.jsonl");
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, r#"{"mediaVersion":2,"type":"assistant"#).unwrap();
    let payload = json!({"sessionId":"source","agentId":"reader"});
    let error = execute("getArchivedRecordMessages", &options, &payload, &CancellationToken::new())
        .await
        .unwrap_err();
    assert_eq!(error.code, "UNSUPPORTED_MEDIA_VERSION");
}

#[tokio::test]
async fn private_references_require_a_supported_version_even_with_valid_bytes() {
    let (_store, options) = Store::new();
    let source = path("source", &options);
    let digest = assets::store(&source, b"abc").await.unwrap();
    let token = CancellationToken::new();
    let payload = json!({"sessionId":"source"});
    let mut entry = json!({"type":"user","message":{"role":"user","content":[image(&digest)]}});
    for version in [None, Some(2)] {
        if let Some(version) = version {
            entry["mediaVersion"] = json!(version);
        }
        fs::write(&source, format!("{entry}\n")).unwrap();
        for operation in ["getSessionMessages", "forkSession"] {
            let error = execute(operation, &options, &payload, &token)
                .await
                .unwrap_err();
            assert_eq!(error.code, if version.is_none() {
                "INVALID_MEDIA_RECORD"
            } else {
                "UNSUPPORTED_MEDIA_VERSION"
            });
        }
        assert_eq!(fs::read_dir(source.parent().unwrap()).unwrap().count(), 2);
    }
}
