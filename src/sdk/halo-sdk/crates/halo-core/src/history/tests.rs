use super::{
    admin,
    jsonl::{Entry, Reader},
    page,
};
use serde_json::{json, Value};
use std::{
    io::Write,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio_util::sync::CancellationToken;

struct Directory(PathBuf);
impl Directory {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("halo-history-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&path).unwrap();
        Self(path)
    }
}
impl Drop for Directory {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap();
    }
}
fn options(root: &Path) -> Value {
    json!({"cwd":"/fixture/project","env":{"FIXTURE_STORE":root},"conventions":{"configDirEnv":"FIXTURE_STORE"}})
}
fn write_transcript(root: &Path, id: &str, text: &str) -> PathBuf {
    let file = super::transcript_path(id, &options(root));
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(&file, text).unwrap();
    file
}
async fn execute(name: &str, options: &Value, payload: Value) -> Value {
    admin::execute(name, options, &payload, &CancellationToken::new())
        .await
        .unwrap()
}

fn write_records(root: &Path, id: &str, records: &[Value]) -> PathBuf {
    let text = records
        .iter()
        .map(|record| format!("{record}\n"))
        .collect::<String>();
    write_transcript(root, id, &text)
}

fn checkpoint(messages: &[Value], summary: &str) -> Value {
    json!({"type":"compact_checkpoint","checkpointVersion":1,"uuid":"checkpoint",
        "summary":summary,"messages":messages})
}

async fn load_resume(root: &Path, id: &str, strict: bool) -> crate::error::Result<Vec<Value>> {
    let mut config = options(root);
    config.as_object_mut().unwrap().extend(json!({
        "resume":id,"strictResume":strict,"model":"history-fixture","persistSession":false,
        "provider":{"id":"history-fixture","name":"History fixture","__haloSdkNativeProvider":true,
            "capabilities":{"toolCalling":true,"streaming":true,"systemPromptStyle":"top_level"}},
        "tools":[],"skillCatalog":[],"settingSources":[],"collaboration":false,
        "systemPrompt":"History fixture.","thinking":{"type":"disabled"}
    }).as_object().unwrap().clone());
    let session = crate::session::NativeSession::new(config)?;
    let loaded = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let envelope = session
                .next()
                .await?
                .expect("session closed before reporting preparation");
            match envelope["kind"].as_str().unwrap() {
                "ready" => break,
                "error" => {
                    return Err(serde_json::from_value::<crate::error::Error>(envelope).unwrap())
                }
                "log" | "work_complete" => {}
                kind => panic!("unexpected resume preparation envelope: {kind}"),
            }
        }
        let history = session.command("readHistory", json!([])).await?;
        Ok(history.as_array().unwrap().clone())
    })
    .await;
    session.close();
    tokio::time::timeout(Duration::from_secs(10), async {
        while let Some(envelope) = session.next().await.unwrap() {
            if let Some(id) = envelope["eventId"].as_str() {
                session.event_consumed(id, None);
            }
        }
        session.output_consumed();
        session.wait_closed().await.unwrap();
    })
    .await
    .expect("resumed session did not close");
    loaded.expect("resume preparation did not settle")
}

#[tokio::test]
async fn claude_code_block_transcripts_preserve_parallel_and_interleaved_results() {
    let directory = Directory::new();
    for (name, source, roles, assistant_index, assistant_types, result_index, result_types) in [
        ("parallel", include_str!("fixtures/cc-2.1.89-parallel-tools.jsonl"), vec!["user","assistant","user","assistant","user"], 1, vec!["text","tool_use","tool_use","tool_use"], 2, vec!["tool_result","tool_result","tool_result","text"]),
        ("interleaved", include_str!("fixtures/cc-2.1.310-interleaved.jsonl"), vec!["user","user","assistant","user","assistant"], 2, vec!["thinking","tool_use","tool_use"], 3, vec!["tool_result","tool_result"]),
    ] {
        let path = write_transcript(&directory.0, name, source);
        let report = super::read_report(&path, None).await.unwrap();
        assert_eq!(report.messages.iter().map(|message| message["role"].as_str().unwrap()).collect::<Vec<_>>(), roles);
        let types = |index: usize| report.messages[index]["content"].as_array().unwrap().iter().map(|block| block["type"].as_str().unwrap()).collect::<Vec<_>>();
        assert_eq!(types(assistant_index), assistant_types);
        assert_eq!(types(result_index), result_types);
        let (repaired, changes) = crate::core::messages::repair(&report.messages);
        assert_eq!((changes.duplicate_calls, changes.discarded_results, changes.late_results, changes.missing_results, changes.empty_responses), (0,0,0,0,0));
        if name == "parallel" {
            let mut results = repaired[result_index]["content"].as_array().unwrap().iter().filter(|block| block["type"] == "tool_result").map(|block| block["content"].as_str().unwrap()).collect::<Vec<_>>();
            results.sort();
            assert_eq!(results, vec!["contents of a","contents of b","contents of c"]);
        }
    }
}

#[tokio::test]
async fn halo_records_restore_message_for_message_and_exclude_sidechains() {
    let directory = Directory::new();
    let messages = vec![
        json!({"role":"user","content":"Find the config."}),
        json!({"role":"assistant","content":[{"type":"text","text":"Searching."},{"type":"tool_use","id":"t1","name":"Grep","input":{}},{"type":"tool_use","id":"t2","name":"Glob","input":{}}]}),
        json!({"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"a"},{"type":"tool_result","tool_use_id":"t2","content":"b"}]}),
        json!({"role":"assistant","content":[{"type":"text","text":"Found it."}]}),
        json!({"role":"user","content":"Open it."}),
    ];
    let records = messages.iter().enumerate().map(|(index,message)| json!({"type":message["role"],"message":message,"uuid":format!("record-{index}"),"parentUuid":null,"sessionId":"s","timestamp":"2026-10-29T00:00:00.000Z","isSidechain":false,"userType":"external","cwd":"/work","version":"1.0.0"})).collect::<Vec<_>>();
    let path = write_records(&directory.0, "ordinary", &records);
    assert_eq!(super::read_report(&path, None).await.unwrap().messages, messages);
    let path = write_records(&directory.0, "sidechain", &[
        json!({"type":"user","message":{"role":"user","content":"main"}}),
        json!({"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":"side"}}),
        json!({"type":"assistant","message":{"role":"assistant","content":"answer"}}),
    ]);
    assert_eq!(super::read_report(&path, None).await.unwrap().messages, vec![json!({"role":"user","content":"main"}),json!({"role":"assistant","content":"answer"})]);
}

#[tokio::test]
async fn input_origins_follow_grouped_results_anchors_and_compact_checkpoints_without_refs() {
    use crate::core::input_profile::{checkpoint, Observer, Origin, Segments};
    let directory = Directory::new();
    let config = options(&directory.0);
    let journal = super::Journal::new("observed", &config).await.unwrap();
    let path = super::transcript_path("observed", &config);
    let user = json!({"role":"user","content":"a😀b"});
    let input = Origin::input(Segments::parse(&json!([
        {"start":0,"end":1,"category":"automation","ref":1},
        {"start":1,"end":3,"category":"environment","ref":2},
        {"start":3,"end":4,"category":"collaboration","ref":3}
    ])), None);
    journal.append_observed("user", user.clone(), "first", None, true, input.journal()).await.unwrap();
    for (id, kind) in [("a", "mcp_result"), ("b", "skill_body")] {
        let call = json!({"role":"assistant","content":[{"type":"tool_use","id":id,"name":"Run","input":{}}]});
        journal.append("assistant", call, id, Some("reply"), true).await.unwrap();
        let result = json!({"role":"user","content":[{"type":"tool_result","tool_use_id":id,"content":"output"}]});
        let mut origin = Origin::default();
        origin.results.insert(0, (kind, -1));
        journal.append_observed("user", result, &format!("result-{id}"), None, true, origin.journal()).await.unwrap();
    }
    let harness = crate::harness::baseline();
    let mut origins = std::collections::BTreeMap::new();
    let report = super::read_observed(&path, None, &harness, Some(&mut origins)).await.unwrap();
    assert_eq!(report.messages, super::read_report(&path, None).await.unwrap().messages);
    assert_eq!(report.messages.len(), 3);
    assert_eq!(origins[&2].results[&0], ("mcp_result", 0));
    assert_eq!(origins[&2].results[&1], ("skill_body", 0));
    let mut retained = report.messages;
    retained.insert(0, json!({"role":"user","isMeta":true,"content":"summary"}));
    let mut next: std::collections::BTreeMap<_, _> = origins.into_iter().map(|(n,o)| (n + 1, o)).collect();
    next.insert(0, Origin::text("summary"));
    journal.checkpoint_observed(&retained, "summary", checkpoint(&next, retained.len())).await.unwrap();
    let source = std::fs::read_to_string(&path).unwrap();
    assert!(!source.contains("\"ref\"") && !source.contains("-1]"));
    for line in source.lines().take(5) {
        let mut record: Value = serde_json::from_str(line).unwrap();
        let overhead = super::origin_bytes(&record);
        record.as_object_mut().unwrap().shift_remove("inputOrigin");
        assert_eq!(line.len() - overhead, crate::js::data::stringify(&record).len());
    }
    let page = page::read(&path, "observed", &json!({}), &CancellationToken::new()).await.unwrap();
    assert!(!json!(page).to_string().contains("inputOrigin"));
    for anchor in [Some("first"), None] {
        let mut origins = std::collections::BTreeMap::new();
        let report = super::read_observed(&path, anchor, &harness, Some(&mut origins)).await.unwrap();
        assert_eq!(report.messages, if anchor.is_some() { vec![user.clone()] } else { retained.clone() });
        let observer = Observer::new(&json!({"inputProfile":true}));
        observer.with(|state| {
            state.install(origins);
            state.prefix.system(&json!({}), &json!(""), None, None);
            let mut draft = state.begin(false, false, false);
            for (index, message) in report.messages.iter().enumerate() {
                state.message(&mut draft, index, message, Some(index), &[]);
            }
            state.finish(&mut draft);
            let profile = state.submit(&mut draft, &Value::Null, "custom", false);
            assert_eq!(profile["coverage"], "complete");
            assert_eq!(profile["sources"], json!([]));
            let categories = profile["categories"].as_array().unwrap();
            for kind in ["automation", "collaboration", "environment", "protocol"] {
                assert!(categories.iter().any(|row| row[0] == kind), "{profile}");
            }
            for kind in ["summary", "mcp_result", "skill_body"] {
                assert_eq!(categories.iter().any(|row| row[0] == kind), anchor.is_none());
            }
        });
    }
}

#[tokio::test]
async fn invalid_input_origins_do_not_change_history_or_break_strict_resume() {
    let directory = Directory::new();
    let user = json!({"role":"user","content":"original"});
    let mut entry = checkpoint(std::slice::from_ref(&user), "summary");
    entry["inputOrigins"] = json!([[0,{"v":1,"text":"summary"}],[0,{"v":1,"text":"skill_body"}]]);
    let records = [entry,
        json!({"type":"user","message":user,"inputOrigin":{"v":1,"ranges":[{"start":0,"end":40,"category":"memory"}]}}),
        json!({"type":"user","message":user,"inputOrigin":{"v":1,"ranges":[{"start":0,"end":2,"category":"memory","ref":3}]}}),
        json!({"type":"user","message":user,"inputOrigin":{"v":1,"results":[[0,"skill_body"]]}}),
    ];
    let path = write_records(&directory.0, "invalid-origins", &records);
    let mut origins = std::collections::BTreeMap::new();
    let report = super::read_observed(&path, None, &crate::harness::baseline(), Some(&mut origins)).await.unwrap();
    assert!(origins.is_empty());
    assert_eq!(report.damaged, 0);
    assert_eq!(report.messages, vec![user; 4]);
    assert_eq!(load_resume(&directory.0, "invalid-origins", true).await.unwrap(), report.messages);
}

#[tokio::test]
async fn checkpoints_preserve_replacement_boundaries_original_pages_and_parent_chain() {
    let directory = Directory::new();
    let config = options(&directory.0);
    let journal = super::Journal::new("checkpoint-boundaries", &config).await.unwrap();
    let user = json!({"role":"user","content":"original request"});
    let original = json!({"role":"assistant","content":[{"type":"text","text":"original answer"}]});
    let retained = json!({"role":"assistant","content":[{"type":"text","text":"retained answer"}]});
    let later = json!({"role":"assistant","content":[{"type":"text","text":"later answer"}]});
    journal.append("user",user.clone(),"user",None,true).await.unwrap();
    journal.append("assistant",original.clone(),"original",Some("reused"),true).await.unwrap();
    journal.checkpoint(&[json!({"role":"user","content":"first summary"})],"first summary").await.unwrap();
    let reduced = vec![json!({"role":"user","content":"latest summary","isMeta":true}),retained];
    journal.checkpoint(&reduced,"latest summary").await.unwrap();
    journal.append("assistant",later.clone(),"later",Some("reused"),true).await.unwrap();
    let next = json!({"role":"user","content":"later turn"});
    journal.append("user",next.clone(),"next",None,true).await.unwrap();
    let path = super::transcript_path("checkpoint-boundaries",&config);
    let mut expected = reduced;
    expected.extend([later.clone(),next.clone()]);
    let report = super::read_report(&path,None).await.unwrap();
    assert_eq!(report.messages,expected);
    assert_eq!((report.damaged,report.omitted),(0,0));
    assert_eq!(super::read_report(&path,Some("original")).await.unwrap().messages,vec![user.clone(),original.clone()]);
    assert_eq!(super::read_report(&path,Some("later")).await.unwrap().messages,expected[..3]);
    let entries = std::fs::read_to_string(&path).unwrap().lines().map(|line|serde_json::from_str::<Value>(line).unwrap()).collect::<Vec<_>>();
    assert_eq!(entries[3]["type"],"compact_checkpoint");
    assert_eq!(entries[3]["checkpointVersion"],1);
    assert_eq!(entries[3]["parentUuid"],"original");
    assert!(entries[3]["timestamp"].is_string());
    assert_eq!(entries[4]["parentUuid"],"original");
    for include_system in [false,true] {
        let page = page::read(&path,"checkpoint-boundaries",&json!({"includeSystemMessages":include_system}),&CancellationToken::new()).await.unwrap();
        assert_eq!(page.iter().map(|entry|entry["message"].clone()).collect::<Vec<_>>(),vec![user.clone(),original.clone(),later.clone(),next.clone()]);
        assert_eq!(page::read(&path,"checkpoint-boundaries",&json!({"includeSystemMessages":include_system,"offset":2,"limit":1}),&CancellationToken::new()).await.unwrap(),vec![page[2].clone()]);
    }
}

#[tokio::test]
async fn damaged_checkpoints_keep_prior_history_and_large_valid_checkpoints_keep_later_pages() {
    let directory = Directory::new();
    let old = json!({"role":"user","content":"old history remains"});
    let mut unknown = checkpoint(&[json!({"role":"user","content":"not committed"})],"summary");
    unknown["checkpointVersion"] = json!(3);
    let mut malformed = unknown.clone();
    malformed["checkpointVersion"] = json!(1);
    malformed["messages"] = json!([{"role":"user","content":[null]}]);
    let path = write_records(&directory.0,"damaged-checkpoints",&[json!({"type":"user","message":old}),unknown,malformed]);
    std::fs::OpenOptions::new().append(true).open(&path).unwrap().write_all(b"{\"type\":\"compact_checkpoint\"").unwrap();
    let report = super::read_report(&path,None).await.unwrap();
    assert_eq!(report.messages,vec![old]);
    assert_eq!((report.damaged,report.omitted),(3,0));
    assert!(report.tool_context_damaged);
    let reduced = json!({"role":"user","content":"summary ".repeat(20_000)});
    let path = write_records(&directory.0,"ordinary-checkpoint",&[
        json!({"type":"user","message":{"role":"user","content":"original"}}),
        checkpoint(&[reduced.clone()],"summary"),
        json!({"type":"user","message":{"role":"user","content":"next"}}),
    ]);
    assert_eq!(super::read_report(&path,None).await.unwrap().messages,vec![reduced,json!({"role":"user","content":"next"})]);
    let page = page::read(&path,"ordinary-checkpoint",&json!({"offset":1,"limit":1}),&CancellationToken::new()).await.unwrap();
    assert_eq!(page[0]["message"]["content"],"next");
}

#[tokio::test]
async fn archived_checkpoints_and_accounting_preserve_sidechain_grouping() {
    let directory = Directory::new();
    let first = json!({"type":"tool_use","id":"one","name":"Read","input":{"file_path":"/a"}});
    let second = json!({"type":"tool_use","id":"two","name":"Read","input":{"file_path":"/b"}});
    let path = write_records(&directory.0,"archived-checkpoint",&[
        json!({"type":"agent_task","id":"child","version":1}),
        json!({"type":"assistant","uuid":"prior","responseUuid":"reused","isSidechain":true,"message":{"role":"assistant","content":[{"type":"text","text":"old child answer"}]}}),
        json!({"type":"compact_checkpoint","uuid":"child-checkpoint","checkpointVersion":1,"isSidechain":true,"parentUuid":"prior","summary":"child summary","messages":[{"role":"user","content":"child summary"}]}),
        json!({"type":"assistant","isSidechain":true,"parentUuid":"prior","responseUuid":"reused","message":{"role":"assistant","content":[{"type":"text","text":"new child answer"}]}}),
    ]);
    assert_eq!(super::read_report(&path,None).await.unwrap().messages,vec![json!({"role":"user","content":"child summary"}),json!({"role":"assistant","content":[{"type":"text","text":"new child answer"}]})]);
    assert_eq!(page::read(&path,"child",&json!({"includeSystemMessages":true}),&CancellationToken::new()).await.unwrap().len(),2);
    let records = vec![
        json!({"type":"agent_task","id":"child","version":1}),
        json!({"type":"assistant","uuid":"block-one","responseUuid":"response","isSidechain":true,"message":{"role":"assistant","content":[first]}}),
        json!({"type":"assistant","uuid":"block-two","responseUuid":"response","isSidechain":true,"message":{"role":"assistant","content":[second]}}),
        json!({"type":"assistant_metadata","responseUuid":"response","isSidechain":true,"message":{"usage":{"input_tokens":12,"output_tokens":37}}}),
    ];
    let path = write_records(&directory.0,"archived-accounting",&records);
    assert_eq!(records.iter().filter(|entry|entry["message"].get("usage").is_some()).count(),1);
    assert!(records[3]["message"].get("content").is_none());
    assert_eq!(super::read_report(&path,None).await.unwrap().messages,vec![json!({"role":"assistant","content":[first,second]})]);
    let page = page::read(&path,"child",&json!({"offset":1,"limit":1}),&CancellationToken::new()).await.unwrap();
    assert_eq!(page.len(),1);
    assert_eq!(page[0]["message"]["content"],json!([second]));
    assert_eq!(page[0]["message"]["usage"]["input_tokens"].as_f64(), Some(12.0));
    assert_eq!(page[0]["message"]["usage"]["output_tokens"].as_f64(), Some(37.0));
}

#[tokio::test]
async fn completed_tool_blocks_restore_without_synthetic_results() {
    let directory = Directory::new();
    let first = json!({"type":"tool_use","id":"one","name":"Read","input":{"file_path":"/a"}});
    let second = json!({"type":"tool_use","id":"two","name":"Read","input":{"file_path":"/b"}});
    let records = vec![
        json!({"type":"assistant","uuid":"block-one","responseUuid":"response","message":{"role":"assistant","content":[first]}}),
        json!({"type":"assistant","uuid":"block-two","parentUuid":"block-one","responseUuid":"response","message":{"role":"assistant","content":[second]}}),
        json!({"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"one","content":"a"},{"type":"tool_result","tool_use_id":"two","content":"b"}]}}),
    ];
    let path = write_records(&directory.0,"complete-tool-blocks",&records);
    let report = super::read_report(&path,None).await.unwrap();
    assert_eq!(report.messages.len(),2);
    assert_eq!(report.messages[0],json!({"role":"assistant","content":[first,second]}));
    assert_eq!(crate::core::messages::repair(&report.messages).0,report.messages);
    assert_eq!(records[..2].iter().map(|record|record["message"]["content"].as_array().unwrap().len()).collect::<Vec<_>>(),vec![1,1]);
    assert_eq!(records[1]["parentUuid"],"block-one");
}

#[tokio::test]
async fn journal_roundtrip_paths_metadata_stop_points_and_malformed_lines_preserve_contracts() {
    let directory = Directory::new();
    let mut config = options(&directory.0);
    config["cwd"] = json!("/Users/dev/my-project");
    let path = super::transcript_path("sess-id",&config);
    assert!(path.to_string_lossy().contains("-Users-dev-my-project"));
    assert!(path.ends_with("projects/-Users-dev-my-project/sess-id.jsonl"));
    let journal = super::Journal::new("sess-id",&config).await.unwrap();
    journal.flush().await.unwrap();
    for (id,role,content) in [("u1","user","Hello"),("u2","assistant","World"),("u3","user","msg3"),("u4","assistant","msg4")] {
        journal.append(role,json!({"role":role,"content":content}),id,None,true).await.unwrap();
    }
    journal.flush().await.unwrap();
    let records = std::fs::read_to_string(&path).unwrap().lines().map(|line|serde_json::from_str::<Value>(line).unwrap()).collect::<Vec<_>>();
    assert_eq!(records.len(),4);
    for entry in &records {
        assert_eq!(entry["userType"],"external");
        assert_eq!(entry["cwd"],"/Users/dev/my-project");
        assert!(!entry["version"].as_str().unwrap().is_empty());
        if let Some(branch)=entry.get("gitBranch") { assert!(branch.is_string()); }
    }
    assert_eq!(records[0]["uuid"],"u1");
    assert!(records[0]["parentUuid"].is_null());
    assert_eq!(records[1]["uuid"],"u2");
    assert_eq!(records[1]["parentUuid"],"u1");
    let expected = vec![json!({"role":"user","content":"Hello"}),json!({"role":"assistant","content":"World"}),json!({"role":"user","content":"msg3"}),json!({"role":"assistant","content":"msg4"})];
    assert_eq!(super::read_report(&path,None).await.unwrap().messages,expected);
    assert_eq!(super::read_report(&path,Some("u2")).await.unwrap().messages,expected[..2]);
    assert_eq!(super::read_report(&path,Some("non-existent-uuid")).await.unwrap().messages,expected);
    std::fs::OpenOptions::new().append(true).open(&path).unwrap().write_all(b"{malformed}\n").unwrap();
    assert_eq!(super::read_report(&path,None).await.unwrap().messages,expected);
    let other = options(&directory.0.join("other"));
    assert!(!super::transcript_path("sess-id",&other).exists());
    assert!(super::read_report(&super::transcript_path("missing",&config),None).await.is_err());
}

#[tokio::test]
async fn response_groups_do_not_cross_users_scopes_or_local_attempts() {
    let directory = Directory::new();
    let block = json!({"role":"assistant","content":[{"type":"tool_use","id":"one","name":"Read","input":{}}]});
    let path = write_records(&directory.0,"scopes",&[
        json!({"type":"assistant","message":block,"sessionId":"one","responseUuid":"response","parent_tool_use_id":null}),
        json!({"type":"assistant","message":block,"sessionId":"one","responseUuid":"response","parent_tool_use_id":"parent"}),
        json!({"type":"assistant","message":block,"sessionId":"two","responseUuid":"response","parent_tool_use_id":"parent"}),
        json!({"type":"assistant","message":block,"sessionId":"two","responseUuid":"another","parent_tool_use_id":"parent"}),
    ]);
    assert_eq!(super::read_report(&path,None).await.unwrap().messages.len(),4);
    let path = write_records(&directory.0,"users",&[
        json!({"type":"assistant","message":block,"responseUuid":"response"}),
        json!({"type":"user","message":{"role":"user","content":"continue"}}),
        json!({"type":"assistant","message":block,"responseUuid":"response"}),
        json!({"type":"assistant","message":{"role":"assistant","content":"done"}}),
        json!({"type":"assistant","message":{"role":"assistant","content":"next"}}),
    ]);
    assert_eq!(super::read_report(&path,None).await.unwrap().messages.len(),5);
}

#[tokio::test]
async fn streamed_blocks_and_accounting_preserve_history_boundaries_and_public_pages() {
    let directory = Directory::new();
    let config = options(&directory.0);
    let journal = super::Journal::new("streamed", &config).await.unwrap();
    let first = json!({"type":"tool_use","id":"one","name":"Read","input":{"file_path":"/a"}});
    let second = json!({"type":"tool_use","id":"two","name":"Read","input":{"file_path":"/b"}});
    journal.append("assistant", json!({"role":"assistant","content":[first]}), "block-one", Some("response"), true).await.unwrap();
    journal.append("assistant", json!({"role":"assistant","content":[second]}), "block-two", Some("response"), true).await.unwrap();
    journal.append("assistant_metadata", json!({"id":"provider-id","role":"assistant","model":"test","usage":{"input_tokens":12,"output_tokens":37},"stop_reason":"tool_use","stop_sequence":null}), "response", Some("response"), true).await.unwrap();
    let path = super::transcript_path("streamed", &config);
    let entries = std::fs::read_to_string(&path).unwrap().lines().map(|line|serde_json::from_str::<Value>(line).unwrap()).collect::<Vec<_>>();
    assert_eq!(entries.iter().map(|entry|entry["type"].as_str().unwrap()).collect::<Vec<_>>(), vec!["assistant","assistant","assistant_metadata"]);
    assert_eq!(entries.iter().filter(|entry|entry["message"].get("usage").is_some()).count(),1);
    assert!(entries[2]["message"].get("content").is_none());
    assert_eq!(entries[1]["parentUuid"],"block-one");
    assert_eq!(super::read_report(&path,None).await.unwrap().messages,vec![json!({"role":"assistant","content":[first,second]})]);
    assert_eq!(super::read_report(&path,Some("block-one")).await.unwrap().messages,vec![json!({"role":"assistant","content":[first]})]);
    let page = page::read(&path,"streamed",&json!({}),&CancellationToken::new()).await.unwrap();
    assert_eq!(page.len(),2);
    assert!(page[0]["message"].get("usage").is_none());
    assert_eq!(page[1]["message"]["content"],json!([second]));
    assert_eq!(page[1]["message"]["usage"]["input_tokens"].as_f64(), Some(12.0));
    assert_eq!(page[1]["message"]["usage"]["output_tokens"].as_f64(), Some(37.0));
    assert_eq!(page[1]["message"]["stop_reason"],"tool_use");
    assert_eq!(page::read(&path,"streamed",&json!({"offset":1,"limit":1}),&CancellationToken::new()).await.unwrap(),vec![page[1].clone()]);
    assert!(page::read(&path,"streamed",&json!({"limit":1}),&CancellationToken::new()).await.unwrap()[0]["message"].get("usage").is_none());
    journal.append("user",json!({"role":"user","content":"next"}),"next",None,true).await.unwrap();
    let entries = std::fs::read_to_string(&path).unwrap().lines().map(|line|serde_json::from_str::<Value>(line).unwrap()).collect::<Vec<_>>();
    assert_eq!(entries[3]["parentUuid"],"block-two");
}

#[tokio::test]
async fn restoration_keeps_the_latest_handover_and_its_complete_tool_exchange() {
    let directory = Directory::new();
    let messages = vec![
        json!({"role":"user","content":"Current task: verify the inventory totals."}),
        json!({"role":"assistant","content":[{"type":"tool_use","id":"inventory-read","name":"Read","input":{"file_path":"/fixture/inventory.txt"}}]}),
        json!({"role":"user","content":[{"type":"tool_result","tool_use_id":"inventory-read","content":"12 items"}]}),
        json!({"role":"assistant","content":"The inventory total is 12."}),
    ];
    let mut records = vec![
        json!({"type":"user","message":{"role":"user","content":"An obsolete task."}}),
        json!({"type":"system","subtype":"compact_boundary"}),
        json!({"type":"user","message":{"role":"user","content":"An earlier handover."}}),
        json!({"type":"assistant","message":{"role":"assistant","content":"Intermediate work."}}),
        json!({"type":"system","subtype":"compact_boundary"}),
    ];
    records.extend(
        messages
            .iter()
            .map(|message| json!({"type":message["role"],"message":message})),
    );
    let path = write_records(&directory.0, "handover", &records);
    let report = super::read_report(&path, None).await.unwrap();
    assert_eq!(report.omitted, 0);
    assert_eq!(report.damaged, 0);
    assert_eq!(report.messages, messages);
    let (repaired, changes) = crate::core::messages::repair(&report.messages);
    assert_eq!(repaired, messages);
    assert_eq!(
        (
            changes.duplicate_calls,
            changes.discarded_results,
            changes.late_results,
            changes.missing_results,
            changes.empty_responses
        ),
        (0, 0, 0, 0, 0)
    );
}

#[tokio::test]
async fn bounded_tail_restores_main_and_sidechain_checkpoints() {
    let directory = Directory::new();
    let messages = vec![json!({"role":"user","content":"tail summary"})];
    for sidechain in [false, true] {
        let header = if sidechain {
            json!({"type":"agent_task","version":1,"id":"child"})
        } else {
            json!({"type":"user","message":{"role":"user","content":"old main message"}})
        };
        let path = write_records(
            &directory.0,
            if sidechain { "child-tail" } else { "main-tail" },
            &[header],
        );
        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap();
        file.set_len(70 * 1024 * 1024).unwrap();
        let mut record = checkpoint(&messages, "tail summary");
        record["isSidechain"] = json!(sidechain);
        write!(file, "\n{record}\n").unwrap();
        drop(file);
        let report = super::read_report(&path, None).await.unwrap();
        assert_eq!(report.messages, messages, "sidechain={sidechain}");
        assert_eq!(
            (report.damaged, report.omitted),
            (0, 0),
            "sidechain={sidechain}"
        );
    }
}

#[tokio::test]
async fn oversized_checkpoint_does_not_replace_readable_history() {
    let directory = Directory::new();
    let original = json!({"role":"user","content":"original history"});
    let oversized = checkpoint(
        &[json!({"role":"user","content":"x".repeat(16 * 1024 * 1024)})],
        "summary",
    );
    let path = write_records(
        &directory.0,
        "oversized-checkpoint",
        &[json!({"type":"user","message":original}), oversized],
    );
    let report = super::read_report(&path, None).await.unwrap();
    assert_eq!(report.messages, vec![original]);
    assert_eq!((report.damaged, report.omitted), (1, 0));
}

#[tokio::test]
async fn checkpoint_history_still_obeys_the_retained_message_limit() {
    let directory = Directory::new();
    let messages = (0..4096)
        .map(|index| json!({"role":"user","content":format!("kept-{index}")}))
        .collect::<Vec<_>>();
    let path = write_records(
        &directory.0,
        "checkpoint-count",
        &[
            checkpoint(&messages, "summary"),
            json!({"type":"user","message":{"role":"user","content":"later turn"}}),
        ],
    );
    let report = super::read_report(&path, None).await.unwrap();
    assert_eq!(report.omitted, 1);
    assert_eq!(report.messages.len(), 4097);
    assert!(report.messages[0]["content"]
        .as_str()
        .unwrap()
        .contains("omitted"));
    assert_eq!(report.messages[1]["content"], "kept-1");
    assert_eq!(report.messages.last().unwrap()["content"], "later turn");
}

#[tokio::test]
async fn bounded_restore_recovers_the_tail_after_a_sparse_broken_record() {
    let directory = Directory::new();
    let path = write_transcript(&directory.0, "broken-tail", "");
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap();
    file.set_len(1024 * 1024 * 1024).unwrap();
    write!(
        file,
        "\n{}\n",
        json!({"type":"user","message":{"role":"user","content":"latest durable message"}})
    )
    .unwrap();
    drop(file);
    let report = super::read_report(&path, None).await.unwrap();
    assert_eq!(report.messages.len(), 2);
    assert!(report.messages[0]["content"]
        .as_str()
        .unwrap()
        .contains("omitted"));
    assert_eq!(report.messages[1]["content"], "latest durable message");
}

#[tokio::test]
async fn page_stops_before_a_sparse_trailing_record() {
    let directory = Directory::new();
    let path = write_records(
        &directory.0,
        "page-tail",
        &[json!({"type":"user","message":{"role":"user","content":"first"}})],
    );
    std::fs::OpenOptions::new()
        .write(true)
        .open(&path)
        .unwrap()
        .set_len(1024 * 1024 * 1024)
        .unwrap();
    assert_eq!(
        page::read(
            &path,
            "test",
            &json!({"limit":1}),
            &CancellationToken::new()
        )
        .await
        .unwrap()
        .len(),
        1
    );
    let error = page::read(
        &path,
        "test",
        &json!({"limit":2}),
        &CancellationToken::new(),
    )
    .await
    .unwrap_err();
    assert!(error.message.contains("32 MiB"));
}

#[tokio::test]
async fn multi_image_record_fits_the_restoration_and_page_budgets() {
    let directory = Directory::new();
    let image = json!({"type":"image","source":{"type":"base64","media_type":"image/png","data":"A".repeat(6 * 1024 * 1024)}});
    let path = write_records(
        &directory.0,
        "images",
        &[json!({"type":"user","message":{"role":"user","content":[image,image]}})],
    );
    let report = super::read_report(&path, None).await.unwrap();
    assert_eq!(report.messages.len(), 1);
    assert_eq!(report.messages[0]["content"].as_array().unwrap().len(), 2);
    assert_eq!(
        page::read(
            &path,
            "test",
            &json!({"limit":1}),
            &CancellationToken::new()
        )
        .await
        .unwrap()
        .len(),
        1
    );
}

#[tokio::test]
async fn newer_media_is_not_recovered_as_legacy_history() {
    let directory = Directory::new();
    let root = &directory.0;
    let legacy = json!({"type":"user","uuid":"old","message":{"role":"user","content":"hello","mediaVersion":1}});
    write_records(root, "legacy", &[legacy.clone()]);
    assert_eq!(load_resume(root, "legacy", true).await.unwrap().len(), 1);
    for record in [
        json!({"mediaVersion":1,"type":"user","message":{"role":"user","content":"new"}}).to_string(),
        json!({"type":"assistant_metadata","mediaVersion":null}).to_string(),
        json!({"type":"compact_checkpoint","mediaVersion":2}).to_string(),
        r#"{"mediaVersion":1,"type":"user"#.to_owned(),
    ] {
        let text = format!("{legacy}\n{record}");
        let path = write_transcript(root, "media", &text);
        for strict in [false, true] {
            let error = load_resume(root, "media", strict).await.unwrap_err();
            assert_eq!(error.code, super::UNSUPPORTED_MEDIA_VERSION);
            assert!(error.message.contains("Upgrade"));
        }
        for operation in ["forkSession", "getSessionMessages"] {
            let error = admin::execute(operation, &options(root), &json!({"sessionId":"media"}),
                &CancellationToken::new()).await.unwrap_err();
            assert_eq!(error.code, super::UNSUPPORTED_MEDIA_VERSION);
        }
        assert_eq!(std::fs::read_to_string(path).unwrap(), text);
    }
}

#[tokio::test]
async fn strict_resume_refuses_missing_history() {
    let directory = Directory::new();
    let error = load_resume(&directory.0, "missing", true)
        .await
        .unwrap_err();
    assert_eq!(error.code, "RESUME_HISTORY_UNAVAILABLE");
    assert_eq!(
        error.details.as_ref().unwrap()["name"],
        "ResumeHistoryError"
    );
    assert_eq!(error.details.unwrap()["reason"], "missing");
}

#[tokio::test]
async fn strict_resume_refuses_history_without_readable_messages() {
    let directory = Directory::new();
    write_records(
        &directory.0,
        "unreadable",
        &[json!({"type":"queue-operation"})],
    );
    let error = load_resume(&directory.0, "unreadable", true)
        .await
        .unwrap_err();
    assert_eq!(error.details.unwrap()["reason"], "unreadable");
}

fn empty_history(session: &str) -> Value {
    json!({"type":"empty_history","uuid":"empty-history","parentUuid":null,"sessionId":session,
        "isSidechain":false,"userType":"external","cwd":"/fixture/project","version":"1.0.0"})
}

#[tokio::test]
async fn strict_resume_restores_a_recorded_empty_history_and_what_follows_it() {
    let directory = Directory::new();
    write_records(&directory.0, "commands", &[empty_history("commands")]);
    assert!(load_resume(&directory.0, "commands", true)
        .await
        .unwrap()
        .is_empty());
    write_records(
        &directory.0,
        "continued",
        &[
            empty_history("continued"),
            json!({"type":"user","message":{"role":"user","content":"after commands"}}),
            json!({"type":"assistant","message":{"id":"m1","role":"assistant","content":[{"type":"text","text":"answered"}]}}),
        ],
    );
    assert_eq!(
        load_resume(&directory.0, "continued", true).await.unwrap(),
        vec![
            json!({"role":"user","content":"after commands"}),
            json!({"role":"assistant","content":[{"type":"text","text":"answered"}]}),
        ]
    );
}

#[tokio::test]
async fn a_recorded_empty_history_does_not_cover_records_that_follow_it() {
    let directory = Directory::new();
    write_records(
        &directory.0,
        "unreadable",
        &[
            empty_history("unreadable"),
            json!({"type":"user","message":{"role":"user","content":5}}),
        ],
    );
    let error = load_resume(&directory.0, "unreadable", true)
        .await
        .unwrap_err();
    assert_eq!(error.details.unwrap()["reason"], "unreadable");
    let damaged = write_transcript(
        &directory.0,
        "damaged",
        &format!("{}\n{{\"type\":\"user\",\"mess\n", empty_history("damaged")),
    );
    assert!(!super::read_report(&damaged, None).await.unwrap().empty_history);
    let error = load_resume(&directory.0, "damaged", true)
        .await
        .unwrap_err();
    assert_eq!(error.details.unwrap()["reason"], "incomplete");
    let mut marked = empty_history("marked");
    marked["toolContextVersion"] = json!(2);
    marked["toolContextRecord"] = json!(false);
    write_records(&directory.0, "marked", &[marked]);
    for strict in [true, false] {
        let error = load_resume(&directory.0, "marked", strict)
            .await
            .unwrap_err();
        assert_eq!(error.details.unwrap()["reason"], "incomplete");
    }
}

#[tokio::test]
async fn context_inspection_reports_a_recorded_empty_history_in_the_format_a_new_session_adopts() {
    let directory = Directory::new();
    let options = options(&directory.0);
    write_records(&directory.0, "commands", &[empty_history("commands")]);
    assert_eq!(
        super::read_session_tool_context_mode("commands", options.clone())
            .await
            .unwrap(),
        "deferred"
    );
    write_records(
        &directory.0,
        "legacy",
        &[
            empty_history("legacy"),
            json!({"type":"user","message":{"role":"user","content":"legacy"}}),
        ],
    );
    assert_eq!(
        super::read_session_tool_context_mode("legacy", options.clone())
            .await
            .unwrap(),
        "full"
    );
    write_records(&directory.0, "unreadable", &[json!({"type":"queue-operation"})]);
    let error = super::read_session_tool_context_mode("unreadable", options)
        .await
        .unwrap_err();
    assert_eq!(error.details.unwrap()["reason"], "unreadable");
}

#[tokio::test]
async fn strict_resume_refuses_damaged_records() {
    let directory = Directory::new();
    write_transcript(
        &directory.0,
        "damaged",
        &format!(
            "{}\n{{\"type\":\"assistant\",\"mess\n{}\n",
            json!({"type":"user","message":{"role":"user","content":"hello"}}),
            json!({"type":"user","message":{"role":"user","content":"again"}})
        ),
    );
    let error = load_resume(&directory.0, "damaged", true)
        .await
        .unwrap_err();
    assert_eq!(error.details.unwrap()["reason"], "incomplete");
}

#[tokio::test]
async fn strict_resume_refuses_recorded_results_that_cannot_be_paired() {
    let directory = Directory::new();
    write_records(
        &directory.0,
        "unpaired",
        &[
            json!({"type":"user","message":{"role":"user","content":"go"}}),
            json!({"type":"assistant","message":{"id":"m1","role":"assistant","content":[{"type":"tool_use","id":"a","name":"Read","input":{}}]}}),
            json!({"type":"assistant","message":{"id":"m2","role":"assistant","content":[{"type":"tool_use","id":"b","name":"Read","input":{}}]}}),
            json!({"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"a","content":"output a"}]}}),
            json!({"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"b","content":"output b"}]}}),
            json!({"type":"user","message":{"role":"user","content":"next"}}),
        ],
    );
    let error = load_resume(&directory.0, "unpaired", true)
        .await
        .unwrap_err();
    assert_eq!(error.details.unwrap()["reason"], "incomplete");
}

#[tokio::test]
async fn strict_resume_repairs_calls_with_no_recorded_result_anywhere_in_history() {
    let directory = Directory::new();
    write_records(
        &directory.0,
        "unfinished",
        &[
            json!({"type":"user","message":{"role":"user","content":"go"}}),
            json!({"type":"assistant","message":{"id":"m1","role":"assistant","content":[{"type":"tool_use","id":"stopped","name":"Read","input":{}}]}}),
            json!({"type":"user","message":{"role":"user","content":"carry on"}}),
            json!({"type":"assistant","message":{"id":"m2","role":"assistant","content":[{"type":"text","text":"ok"}]}}),
            json!({"type":"user","message":{"role":"user","content":"once more"}}),
            json!({"type":"assistant","message":{"id":"m3","role":"assistant","content":[{"type":"tool_use","id":"running","name":"Read","input":{}}]}}),
        ],
    );
    let messages = load_resume(&directory.0, "unfinished", true).await.unwrap();
    assert!(json!(messages).to_string().contains("stopped"));
    assert_eq!(messages.last().unwrap()["role"], "user");
    let repaired = messages
        .iter()
        .flat_map(|message| message["content"].as_array().into_iter().flatten())
        .filter(|block| block["type"] == "tool_result")
        .collect::<Vec<_>>();
    assert_eq!(repaired.len(), 2);
    assert!(repaired.iter().all(|block| block["is_error"] == true));
    assert_eq!(repaired[0]["tool_use_id"], "stopped");
    assert_eq!(repaired[1]["tool_use_id"], "running");
}

#[tokio::test]
async fn nonstrict_resume_keeps_readable_history_and_allows_a_missing_transcript() {
    let directory = Directory::new();
    assert!(load_resume(&directory.0, "missing", false)
        .await
        .unwrap()
        .is_empty());
    write_transcript(
        &directory.0,
        "partial",
        &format!(
            "{}\n{{broken\n{}\n",
            json!({"type":"user","message":{"role":"user","content":"hello"}}),
            json!({"type":"assistant","message":{"id":"m1","role":"assistant","content":[{"type":"text","text":"hi"}]}})
        ),
    );
    let messages = load_resume(&directory.0, "partial", false).await.unwrap();
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[0], json!({"role":"user","content":"hello"}));
    assert_eq!(
        messages[1],
        json!({"role":"assistant","content":[{"type":"text","text":"hi"}]})
    );
}

#[tokio::test]
async fn bounded_restore_renders_only_its_own_omission_notice_for_the_selected_model() {
    let directory = Directory::new();
    let original = "[Earlier conversation was omitted from active memory to stay within the history size limit. The original transcript remains on disk. Do not assume missing details.]";
    let mut lines = String::new();
    for index in 0..=super::MAX_HISTORY_MESSAGES {
        let text = if index == super::MAX_HISTORY_MESSAGES {
            original
        } else {
            "Earlier input."
        };
        lines.push_str(&serde_json::to_string(&json!({"type":"user","uuid":index.to_string(),"message":{"role":"user","content":text}})).unwrap());
        lines.push('\n');
    }
    let path = write_transcript(&directory.0, "bounded", &lines);
    let baseline = super::read_report(&path, None).await.unwrap();
    assert!(baseline.omitted > 0);
    assert_eq!(baseline.messages[0]["content"], original);
    let harness = crate::harness::Harness::from_config(&json!({"models":{
        "first":{"context.history.bounded_omission":"First model omission notice."},
        "second":{"context.history.bounded_omission":"Second model omission notice."}
    }}))
    .unwrap();
    for (model, expected) in [
        ("first", "First model omission notice."),
        ("second", "Second model omission notice."),
    ] {
        let report = super::read_report_with_harness(&path, None, &harness.for_model(model))
            .await
            .unwrap();
        assert_eq!(report.omitted, baseline.omitted);
        assert_eq!(report.messages[0]["content"], expected);
        assert_eq!(report.messages[1..], baseline.messages[1..]);
        assert_eq!(report.messages.last().unwrap()["content"], original);
    }
}

#[cfg(unix)]
#[tokio::test]
async fn only_persisted_sessions_probe_git_and_store_the_observed_branch() {
    use std::os::unix::fs::PermissionsExt;
    let directory = Directory::new();
    let executable = directory.0.join("git");
    let observations = directory.0.join("probes.txt");
    std::fs::write(&executable, "#!/bin/sh\nprintf '%s\\n' probe >> \"$HALO_FIXTURE_PROBE_LOG\"\nprintf '%s\\n' fixture-branch\n").unwrap();
    std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
    let options = json!({"cwd":directory.0,"env":{"HOME":directory.0,"CLAUDE_CONFIG_DIR":directory.0.join("state")},
        "nativeProcessEnv":{"PATH":directory.0,"HALO_FIXTURE_PROBE_LOG":observations}});
    for (session_id, mode) in [
        ("ephemeral", json!({"persistSession":false})),
        ("query", json!({"nativeQuery":true})),
    ] {
        let mut configured = options.clone();
        configured
            .as_object_mut()
            .unwrap()
            .extend(mode.as_object().unwrap().clone());
        let journal = super::Journal::new(session_id, &configured).await.unwrap();
        journal
            .append(
                "user",
                json!({"role":"user","content":"Input"}),
                "input",
                None,
                true,
            )
            .await
            .unwrap();
        journal.flush().await.unwrap();
        assert!(!observations.exists());
        assert!(!super::transcript_path(session_id, &configured).exists());
    }
    let journal = super::Journal::new("persisted", &options).await.unwrap();
    journal
        .append(
            "user",
            json!({"role":"user","content":"Input"}),
            "input",
            None,
            true,
        )
        .await
        .unwrap();
    journal.flush().await.unwrap();
    assert_eq!(std::fs::read_to_string(observations).unwrap(), "probe\n");
    let entry: Value = serde_json::from_str(
        &std::fs::read_to_string(super::transcript_path("persisted", &options)).unwrap(),
    )
    .unwrap();
    assert_eq!(entry["gitBranch"], "fixture-branch");
}

#[cfg(unix)]
#[tokio::test]
async fn timed_out_git_probe_returns_no_branch_and_reaps_the_child() {
    use std::{os::unix::fs::PermissionsExt, time::Duration};
    let directory = Directory::new();
    let executable = directory.0.join("git");
    let pid_file = directory.0.join("probe.pid");
    std::fs::write(&executable, "#!/bin/sh\nprintf '%s\\n' \"$$\" > \"$PROBE_PID\"\nexec /bin/sleep 30\n").unwrap();
    std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
    let options = json!({"nativeProcessEnv":{"PATH":directory.0,"PROBE_PID":pid_file}});
    let branch = tokio::time::timeout(
        Duration::from_secs(5),
        super::probe_git_branch(directory.0.to_str().unwrap(), &options),
    )
    .await
    .expect("a timed out probe must not block session preparation");
    assert_eq!(branch, None);
    let pid: i32 = std::fs::read_to_string(pid_file).unwrap().trim().parse().unwrap();
    assert_ne!(unsafe { libc::kill(pid, 0) }, 0);
    assert_eq!(std::io::Error::last_os_error().raw_os_error(), Some(libc::ESRCH));
}

#[tokio::test]
async fn public_pages_and_line_offsets_match_fixtures() {
    let fixture: Value = serde_json::from_str(include_str!("fixtures/public-pages.json")).unwrap();
    let directory = Directory::new();
    for (name, text) in fixture["datasets"].as_object().unwrap() {
        std::fs::write(directory.0.join(name), text.as_str().unwrap()).unwrap();
    }
    for case in fixture["pages"].as_array().unwrap() {
        let result = page::read(
            &directory.0.join(case["dataset"].as_str().unwrap()),
            "fallback",
            &case["options"],
            &CancellationToken::new(),
        )
        .await;
        if let Some(error) = case.get("error") {
            let result = result.unwrap_err();
            assert_eq!(result.message, error["message"].as_str().unwrap());
            assert_eq!(result.details.unwrap()["name"], error["name"]);
        } else {
            assert_eq!(
                crate::js::stringify(&json!(result.unwrap())),
                crate::js::stringify(&case["expected"]),
                "{}",
                case["options"]
            );
        }
    }
    for case in fixture["lines"].as_array().unwrap() {
        let mut reader = Reader::open(
            &directory.0.join("malformed"),
            case["start"].as_u64().unwrap(),
            false,
            &CancellationToken::new(),
        )
        .await
        .unwrap();
        let mut records = Vec::new();
        while let Some(Entry::Record(record)) = reader.next().await.unwrap() {
            let mut value = json!({"line":record.line,"bytes":record.bytes,"start":record.start,"end":record.end,"terminated":record.terminated});
            if let Some(parsed) = record.value {
                value["value"] = parsed;
            }
            records.push(value);
        }
        assert_eq!(json!(records), case["expected"], "offset {}", case["start"]);
    }
}
#[tokio::test]
async fn first_prompt_scan_matches_fixtures_and_stays_within_its_prefix() {
    let cases: Value = serde_json::from_str(include_str!("fixtures/first-prompts.json")).unwrap();
    for case in cases.as_array().unwrap() {
        let directory = Directory::new();
        write_transcript(&directory.0, "session", case["text"].as_str().unwrap());
        let mut info = execute(
            "getSessionInfo",
            &options(&directory.0),
            json!({"sessionId":"session"}),
        )
        .await;
        assert!(info["lastModified"].as_f64().unwrap() > 0.0);
        assert!(info["createdAt"].as_f64().unwrap() > 0.0);
        info.as_object_mut().unwrap().shift_remove("lastModified");
        info.as_object_mut().unwrap().shift_remove("createdAt");
        assert_eq!(info, case["expected"], "{}", case["name"]);
    }
}
#[tokio::test]
async fn metadata_archives_and_forks_preserve_isolated_storage_and_real_effects() {
    let directory = Directory::new();
    let config = options(&directory.0);
    let transcript = write_transcript(
        &directory.0,
        "original",
        &format!(
            "{}\nmalformed\n{}\n",
            json!({"type":"user","uuid":"first","sessionId":"original","message":{"role":"user","content":"First request"}}),
            json!({"type":"assistant","uuid":"last","sessionId":"original","message":{"role":"assistant","content":"Answer"}})
        ),
    );
    execute(
        "renameSession",
        &config,
        json!({"sessionId":"original","title":"Title"}),
    )
    .await;
    execute(
        "tagSession",
        &config,
        json!({"sessionId":"original","tag":"marked"}),
    )
    .await;
    let info = execute("getSessionInfo", &config, json!({"sessionId":"original"})).await;
    assert_eq!(info["summary"], "Title");
    assert_eq!(info["firstPrompt"], "First request");
    assert_eq!(info["tag"], "marked");
    execute(
        "tagSession",
        &config,
        json!({"sessionId":"original","tag":Value::Null}),
    )
    .await;
    assert!(
        execute("getSessionInfo", &config, json!({"sessionId":"original"}))
            .await
            .get("tag")
            .is_none()
    );
    let before = execute("listSessions", &config, json!({})).await;
    let mut missing = config.clone();
    missing["upToMessageId"] = json!("missing");
    assert!(admin::execute(
        "forkSession",
        &missing,
        &json!({"sessionId":"original"}),
        &CancellationToken::new()
    )
    .await
    .is_err());
    assert_eq!(execute("listSessions", &config, json!({})).await, before);
    let mut anchored = config.clone();
    anchored["upToMessageId"] = json!("first");
    let fork = execute("forkSession", &anchored, json!({"sessionId":"original"})).await;
    let messages = execute(
        "getSessionMessages",
        &config,
        json!({"sessionId":fork["sessionId"]}),
    )
    .await;
    assert_eq!(messages.as_array().unwrap().len(), 1);
    assert_eq!(messages[0]["session_id"], fork["sessionId"]);
    assert_eq!(messages[0]["uuid"], "first");
    let fork = execute("forkSession", &config, json!({"sessionId":"original"})).await;
    let copied = std::fs::read_to_string(super::transcript_path(
        fork["sessionId"].as_str().unwrap(),
        &config,
    ))
    .unwrap();
    assert!(copied.contains("\nmalformed\n"));
    assert!(!copied.contains("\"sessionId\":\"original\""));
    assert_eq!(
        std::fs::read_to_string(&transcript)
            .unwrap()
            .lines()
            .count(),
        3
    );
    let archive = transcript.parent().unwrap().join("original/subagents");
    std::fs::create_dir_all(&archive).unwrap();
    std::fs::write(
        archive.join("agent-reader.jsonl"),
        format!(
            "{}\n",
            json!({"type":"assistant","message":{"role":"assistant","content":"Archived"}})
        ),
    )
    .unwrap();
    assert_eq!(
        execute(
            "listArchivedRecords",
            &config,
            json!({"sessionId":"original"})
        )
        .await,
        json!(["reader"])
    );
    let messages = execute(
        "getArchivedRecordMessages",
        &config,
        json!({"sessionId":"original","agentId":"reader"}),
    )
    .await;
    assert_eq!(messages[0]["session_id"], "reader");
    assert_eq!(messages[0]["message"]["content"], "Archived");
    let other = options(&directory.0.join("other"));
    assert_eq!(execute("listSessions", &other, json!({})).await, json!([]));
    assert!(crate::js::is_undefined(
        &execute("getSessionInfo", &other, json!({"sessionId":"original"})).await
    ));
    assert!(crate::js::is_undefined(
        &execute(
            "renameSession",
            &other,
            json!({"sessionId":"absent","title":"Advisory metadata"})
        )
        .await
    ));
}
#[tokio::test]
async fn disk_json_preserves_objects_that_resemble_transport_markers() {
    let directory = Directory::new();
    let config = options(&directory.0);
    let raw = json!({"type":"user","uuid":"raw","message":{"role":"user","content":[{"type":"text","text":{"__haloSdkNativeUndefined":true}},{"type":"tool_result","content":{"__haloSdkNativeNumber":"NaN"}}]}});
    write_transcript(
        &directory.0,
        "raw",
        &format!("{}\n", serde_json::to_string(&raw).unwrap()),
    );
    let info = execute("getSessionInfo", &config, json!({"sessionId":"raw"})).await;
    assert_eq!(info["firstPrompt"], "[object Object]");
    let original = execute("getSessionMessages", &config, json!({"sessionId":"raw"})).await;
    assert_eq!(original[0]["message"], raw["message"]);
    let fork = execute("forkSession", &config, json!({"sessionId":"raw"})).await;
    let copied = execute(
        "getSessionMessages",
        &config,
        json!({"sessionId":fork["sessionId"]}),
    )
    .await;
    assert_eq!(copied[0]["message"], raw["message"]);
}
#[tokio::test]
async fn page_and_fork_limits_fail_without_publishing_an_incomplete_copy() {
    let directory = Directory::new();
    let config = options(&directory.0);
    let rows = (0..6000)
        .map(|index| {
            format!(
                "{}\n",
                json!({"type":"user","uuid":format!("record-{index}"),"message":{"role":"user","content":format!("message-{index}")}})
            )
        })
        .collect::<String>();
    let file = write_transcript(&directory.0, "many", &rows);
    let report = super::read_report(&file, None).await.unwrap();
    assert!(report.messages.len() <= 4097);
    assert_eq!(report.messages.last().unwrap()["content"], "message-5999");
    let earlier = super::read_report(&file, Some("record-3")).await.unwrap();
    assert!(earlier.anchor_found);
    assert_eq!(earlier.messages.len(), 4);
    assert_eq!(earlier.messages.last().unwrap()["content"], "message-3");
    assert_eq!(
        page::read(&file, "many", &json!({}), &CancellationToken::new())
            .await
            .unwrap_err()
            .message,
        "History exceeds the default page limit. Supply limit and offset."
    );
    assert_eq!(
        page::read(
            &file,
            "many",
            &json!({"offset":4096,"limit":1}),
            &CancellationToken::new()
        )
        .await
        .unwrap()
        .len(),
        1
    );
    let later = page::read(
        &file,
        "many",
        &json!({"offset":5000,"limit":2}),
        &CancellationToken::new(),
    )
    .await
    .unwrap();
    assert_eq!(
        later
            .iter()
            .map(|entry| entry["message"].clone())
            .collect::<Vec<_>>(),
        vec![
            json!({"role":"user","content":"message-5000"}),
            json!({"role":"user","content":"message-5001"}),
        ]
    );
    let oversized = format!(
        "{}\n{}",
        json!({"type":"assistant","uuid":"first","responseUuid":"reply","message":{"role":"assistant","content":"kept"}}),
        "x".repeat(32 * 1024 * 1024 + 1)
    );
    let file = write_transcript(&directory.0, "oversized", &oversized);
    let page = page::read(
        &file,
        "oversized",
        &json!({"limit":1}),
        &CancellationToken::new(),
    )
    .await
    .unwrap();
    assert_eq!(page.len(), 1);
    assert_eq!(page[0]["uuid"], "first");
    let before = std::fs::read_dir(file.parent().unwrap()).unwrap().count();
    let error = admin::execute(
        "forkSession",
        &config,
        &json!({"sessionId":"oversized"}),
        &CancellationToken::new(),
    )
    .await
    .unwrap_err();
    assert_eq!(error.message, "Transcript record exceeds the 32 MiB limit");
    assert_eq!(
        std::fs::read_dir(file.parent().unwrap()).unwrap().count(),
        before
    );
}

#[tokio::test]
async fn checkpoint_limit_includes_the_last_byte_and_round_trips_at_the_boundary() {
    let directory = Directory::new();
    let config = options(&directory.0);
    let path = super::transcript_path("exact", &config);
    let journal = super::Journal::new("exact", &config).await.unwrap();
    let state = crate::core::tool_context::State::new(&[], &json!({"services":{}}), 32768, 100000.0, &[], false).unwrap();
    let messages = [state.recovery_message(), json!({"role":"user","content":"精确计数\n\""})];
    let origins = json!([[1, {"v":1,"ranges":[{"block":0,"start":0,"end":2,"category":"user"}]}]]);
    journal.checkpoint(&messages, "").await.unwrap();
    assert!(std::fs::read_to_string(&path).unwrap().starts_with("{\"toolContextVersion\":2,"));
    let overhead = std::fs::metadata(&path).unwrap().len() as usize;
    let mut summary = "x".repeat(super::MAX_CHECKPOINT_BYTES - overhead + 1);
    let error = journal.checkpoint_observed(&messages, &summary, Some(origins.clone())).await.unwrap_err();
    assert_eq!(super::Journal::checkpoint_excess(&error), Some(1));
    assert!(journal.has_complete_history().await);
    assert_eq!(std::fs::metadata(&path).unwrap().len() as usize, overhead);
    summary.pop();
    journal.checkpoint_observed(&messages, &summary, Some(origins)).await.unwrap();
    assert_eq!(std::fs::metadata(&path).unwrap().len() as usize, overhead + super::MAX_CHECKPOINT_BYTES);
    let report = super::read_report(&path, None).await.unwrap();
    assert_eq!(report.damaged, 0);
    assert_eq!(report.messages, messages);
}

#[tokio::test]
async fn checkpoint_limits_refuse_before_appending_and_allow_a_later_write() {
    let directory = Directory::new();
    let journal = super::Journal::new("checkpoint-limits", &options(&directory.0))
        .await
        .unwrap();
    journal
        .append(
            "user",
            json!({"role":"user","content":"old history remains"}),
            "old",
            None,
            true,
        )
        .await
        .unwrap();
    let path = super::transcript_path("checkpoint-limits", &options(&directory.0));
    let before = std::fs::read(&path).unwrap();
    let oversized = json!({"role":"user","content":"字".repeat((16 * 1024 * 1024) / 3)});
    let error = journal
        .checkpoint(&[oversized], "summary")
        .await
        .unwrap_err();
    assert_eq!(error.code, "CHECKPOINT_SIZE");
    assert!(error.message.contains("16 MiB"));
    let oversized_count = vec![json!({"role":"user","content":"old"}); 4097];
    let error = journal
        .checkpoint(&oversized_count, "summary")
        .await
        .unwrap_err();
    assert_eq!(error.code, "INVALID_CHECKPOINT");
    assert!(error.message.contains("4096"));
    assert_eq!(std::fs::read(&path).unwrap(), before);
    journal
        .checkpoint(&[json!({"role":"user","content":"small recovery"})], "summary")
        .await
        .unwrap();
    let report = super::read_report(&path, None).await.unwrap();
    assert_eq!(
        report.messages,
        vec![json!({"role":"user","content":"small recovery"})]
    );
}

#[tokio::test]
async fn oversized_tool_context_record_is_refused_without_replacing_prior_history() {
    let directory = Directory::new();
    let journal = super::Journal::new("tool-context-limit", &options(&directory.0))
        .await
        .unwrap();
    journal
        .append(
            "user",
            json!({"role":"user","content":"kept"}),
            "kept",
            None,
            true,
        )
        .await
        .unwrap();
    let path = super::transcript_path("tool-context-limit", &options(&directory.0));
    let before = std::fs::read(&path).unwrap();
    let oversized = json!({"role":"user","content":"large","toolContext":{"version":1,
        "calls":[{"id":"large","definitionVersion":"v","input":{"tool":"mcp__fixture__write",
            "arguments":"x".repeat(8 * 1024 * 1024)}}]}});
    let error = journal
        .append("user", oversized, "large", None, true)
        .await
        .unwrap_err();
    assert_eq!(error.code, "INVALID_TOOL_CONTEXT");
    assert_eq!(std::fs::read(&path).unwrap(), before);
    assert!(!journal.has_complete_history().await);
    journal
        .append(
            "user",
            json!({"role":"user","content":"small"}),
            "small",
            None,
            true,
        )
        .await
        .unwrap();
    let report = super::read_report(&path, None).await.unwrap();
    assert_eq!(
        report.messages,
        vec![
            json!({"role":"user","content":"kept"}),
            json!({"role":"user","content":"small"})
        ]
    );
}

#[tokio::test]
async fn first_append_creates_missing_directories_and_an_empty_cwd_writes_nothing() {
    let directory = Directory::new();
    let root = directory.0.join("nested").join("state");
    let journal = super::Journal::new("created", &options(&root)).await.unwrap();
    let path = super::transcript_path("created", &options(&root));
    assert!(!path.exists());
    journal
        .append(
            "user",
            json!({"role":"user","content":"first"}),
            "first",
            None,
            true,
        )
        .await
        .unwrap();
    assert!(path.exists());
    let disabled = json!({"cwd":"","env":{"FIXTURE_STORE":root}});
    let journal = super::Journal::new("disabled", &disabled).await.unwrap();
    journal
        .append(
            "user",
            json!({"role":"user","content":"ignored"}),
            "ignored",
            None,
            true,
        )
        .await
        .unwrap();
    assert!(!super::transcript_path("disabled", &disabled)
        .parent()
        .unwrap()
        .exists()
        || !super::transcript_path("disabled", &disabled).exists());
    assert!(!journal.has_complete_history().await);
}

#[tokio::test]
async fn flush_waits_for_every_queued_append() {
    let directory = Directory::new();
    let journal = super::Journal::new("flushed", &options(&directory.0))
        .await
        .unwrap();
    for index in 0..32 {
        journal
            .append(
                "user",
                json!({"role":"user","content":format!("turn-{index}")}),
                &format!("uuid-{index}"),
                None,
                true,
            )
            .await
            .unwrap();
    }
    journal.flush().await.unwrap();
    let path = super::transcript_path("flushed", &options(&directory.0));
    let text = std::fs::read_to_string(&path).unwrap();
    assert_eq!(text.lines().count(), 32);
    assert!(text.lines().last().unwrap().contains("turn-31"));
}

#[tokio::test]
async fn failed_strict_append_does_not_poison_later_writes() {
    let directory = Directory::new();
    let journal = super::Journal::new("poisoned", &options(&directory.0))
        .await
        .unwrap();
    let (entered, release) = journal.pause_next_append();
    let pending = tokio::spawn(async move {
        let result = journal
            .append(
                "assistant",
                json!({"role":"assistant","content":[{"type":"text","text":"interrupted"}]}),
                "failed",
                Some("response"),
                true,
            )
            .await;
        let journal = journal;
        (journal, result)
    });
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while !entered.load(std::sync::atomic::Ordering::SeqCst) {
        assert!(std::time::Instant::now() < deadline, "append test gate was not entered");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let path = super::transcript_path("poisoned", &options(&directory.0));
    // A regular file where the project directory belongs makes the append's parent creation fail.
    let projects = path.parent().unwrap().parent().unwrap();
    let _ = std::fs::remove_dir_all(projects);
    std::fs::write(projects, b"not a directory").unwrap();
    release.notify_one();
    let (journal, failed) = pending.await.unwrap();
    assert!(failed.is_err());
    assert!(!journal.has_complete_history().await);
    journal.flush().await.unwrap();
    std::fs::remove_file(projects).unwrap();
    journal
        .append(
            "assistant",
            json!({"role":"assistant","content":[{"type":"text","text":"saved"}]}),
            "saved",
            Some("next"),
            true,
        )
        .await
        .unwrap();
    let report = super::read_report(&path, None).await.unwrap();
    assert_eq!(
        report.messages,
        vec![json!({"role":"assistant","content":[{"type":"text","text":"saved"}]})]
    );
}

#[tokio::test]
async fn stored_transcript_existence_requires_a_readable_file() {
    let directory = Directory::new();
    let path = super::transcript_path("absent", &options(&directory.0));
    assert!(!path.exists());
    assert_eq!(
        execute(
            "getSessionMessages",
            &options(&directory.0),
            json!({"sessionId":"absent"})
        )
        .await,
        json!([])
    );
    assert_eq!(
        execute(
            "getSessionInfo",
            &options(&directory.0),
            json!({"sessionId":"absent"})
        )
        .await,
        crate::js::undefined()
    );
    write_records(
        &directory.0,
        "present",
        &[json!({"type":"user","message":{"role":"user","content":"stored"}})],
    );
    let path = super::transcript_path("present", &options(&directory.0));
    assert!(path.exists());
    assert!(!execute(
        "getSessionMessages",
        &options(&directory.0),
        json!({"sessionId":"present"})
    )
    .await
    .is_null());
}

#[tokio::test]
async fn legacy_records_without_any_optional_metadata_are_still_readable() {
    let directory = Directory::new();
    let path = write_transcript(
        &directory.0,
        "legacy-minimal",
        "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"legacy message\"},\"uuid\":\"legacy\",\"parentUuid\":null,\"sessionId\":\"legacy-minimal\"}\n",
    );
    let report = super::read_report(&path, None).await.unwrap();
    assert_eq!(report.damaged, 0);
    assert_eq!(
        report.messages,
        vec![json!({"role":"user","content":"legacy message"})]
    );
    let page = page::read(&path, "legacy-minimal", &json!({}), &CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(page.len(), 1);
    assert_eq!(page[0]["uuid"], "legacy");
    assert_eq!(page[0]["message"]["content"], "legacy message");
}

#[tokio::test]
async fn archived_record_lookups_are_empty_without_a_destination() {
    let directory = Directory::new();
    assert_eq!(
        execute(
            "listArchivedRecords",
            &options(&directory.0),
            json!({"sessionId":"nothing"}),
        )
        .await,
        json!([])
    );
    assert_eq!(
        execute(
            "getArchivedRecordMessages",
            &options(&directory.0),
            json!({"sessionId":"nothing","agentId":"child"}),
        )
        .await,
        json!([])
    );
    let archive = super::transcript_path("parent", &options(&directory.0))
        .parent()
        .unwrap()
        .join("parent")
        .join("subagents")
        .join("agent-child.jsonl");
    std::fs::create_dir_all(archive.parent().unwrap()).unwrap();
    std::fs::write(
        &archive,
        json!({"type":"assistant","uuid":"archived","message":{"role":"assistant","content":"archived result"}}).to_string()
            + "\n",
    )
    .unwrap();
    assert_eq!(
        execute(
            "listArchivedRecords",
            &options(&directory.0),
            json!({"sessionId":"parent"}),
        )
        .await,
        json!(["child"])
    );
    let messages = execute(
        "getArchivedRecordMessages",
        &options(&directory.0),
        json!({"sessionId":"parent","agentId":"child"}),
    )
    .await;
    assert_eq!(messages[0]["message"]["content"], "archived result");
}
