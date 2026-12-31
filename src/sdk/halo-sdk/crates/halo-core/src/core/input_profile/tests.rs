use super::*;

fn result(bytes: usize) -> Value {
    json!({"role":"user","content":[{"type":"tool_result","tool_use_id":"fixture","content":"x".repeat(bytes)}]})
}

fn attach(state: &mut State, message: &Value) {
    state.results(0, message, &[], HashMap::from([("fixture".into(), ("mcp_result", -1))]));
}

fn projected(state: &mut State, messages: &[Value]) -> Draft {
    let mut draft = state.begin(false, false, false);
    for (index, message) in messages.iter().enumerate() {
        state.message(&mut draft, index, message, Some(index), &[]);
    }
    state.finish(&mut draft);
    draft
}

#[test]
fn only_submitted_instances_repeat_and_replacement_is_not_a_cache_hit() {
    let owner = Observer::new(&json!({"inputProfile":true}));
    owner.with(|state| {
        let original = [result(33_333)];
        attach(state, &original[0]);
        drop(projected(state, &original));
        let send = |state: &mut State, messages: &[Value]| {
            let mut draft = projected(state, messages);
            state.submit(&mut draft, &Value::Null, "custom", false)
        };
        let first = send(state, &original);
        let next = send(state, &original);
        assert_eq!(first["sources"], json!([["mcp_result",-1,10000,0,10000,0]]));
        assert_eq!(next["sources"], json!([["mcp_result",-1,10000,10000,0,0]]));
        state.clear();
        let replaced = [result(6_666)];
        attach(state, &replaced[0]);
        let clipped = send(state, &replaced);
        assert_eq!(clipped["sources"], json!([["mcp_result",-1,2000,0,2000,0]]));
        state.install(state.compacted(&[None], None));
        let summarized = send(state, &[json!({"role":"user","content":"handover"})]);
        assert_eq!(summarized["sources"], json!([]));
        assert_eq!(summarized["categories"], json!([["protocol",4],["summary",3]]));
    });
}

#[test]
fn explicit_handoff_is_distinct_from_unattributed_history_and_current_input() {
    let owner = Observer::new(&json!({"inputProfile":true}));
    let message = json!({"role":"user","content":"task"});
    owner.with(|state| {
        state.prefix.system(&json!({}), &json!(""), None, None);
        let handoff = Origin::input(Segments::parse(&json!([{"start":0,"end":4,"category":"history","ref":17}])), None);
        state.insert(0, handoff);
        let mut draft = projected(state, std::slice::from_ref(&message));
        let profile = state.submit(&mut draft, &Value::Null, "custom", false);
        assert_eq!(profile["coverage"], "complete");
        assert_eq!(profile["sources"], json!([["history",17,2,0,2,0]]));
        state.clear();
        state.insert(1, Origin::default());
        let mut draft = projected(state, &[message.clone(), message, json!({"role":"user","content":"note","isMeta":true})]);
        let profile = state.submit(&mut draft, &Value::Null, "custom", false);
        assert_eq!(profile["coverage"], "partial");
        assert_eq!(profile["categories"], json!([["history",2],["protocol",12],["reminder",2],["unknown",2]]));
        assert_eq!(profile["flags"], json!(["history","unclassified"]));
    });
    owner.set(false);
    assert!(owner.current.lock().unwrap().is_none());
    assert!(owner.checkpoint(3).is_none());
}

#[test]
fn interrupted_prefix_is_unknown_once_even_when_new_content_uses_the_same_source() {
    let owner = Observer::new(&json!({}));
    let ranges = json!([{"start":0,"end":4,"category":"knowledge","ref":4}]);
    let options = json!({"systemPrompt":"role","systemPromptSegments":ranges});
    let start = |state: &mut State| state.prefix.system(&options, &options["systemPrompt"], None, None);
    owner.set(true);
    owner.with(|state| {
        start(state);
        let mut draft = projected(state, &[]);
        assert_eq!(state.submit(&mut draft, &Value::Null, "custom", false)["sources"], json!([["knowledge",4,2,0,2,0]]));
    });
    owner.note_request();
    owner.set(false);
    owner.set(true);
    owner.with(|state| {
        start(state);
        state.insert(0, Origin::input(Segments::parse(&ranges), None));
        let messages = [json!({"role":"user","content":"more"})];
        drop(projected(state, &messages));
        let mut draft = projected(state, &messages);
        let resumed = state.submit(&mut draft, &Value::Null, "custom", false);
        assert_eq!(resumed["sources"], json!([["knowledge",4,4,0,2,2]]));
        let retry = state.submit(&mut draft, &Value::Null, "custom", true);
        assert_eq!(retry["sources"], json!([["knowledge",4,4,4,0,0]]));
        let mut next = projected(state, &messages);
        assert_eq!(state.submit(&mut next, &Value::Null, "custom", false)["sources"], retry["sources"]);
    });
}

#[test]
fn image_notices_do_not_reclassify_unchanged_tool_text() {
    let owner = Observer::new(&json!({"inputProfile":true}));
    owner.with(|state| {
        let mut message = result(0);
        message["content"][0]["content"] = json!([{"type":"text","text":"notes"},{"type":"image"}]);
        attach(state, &message);
        let mut draft = projected(state, std::slice::from_ref(&message));
        let first = state.submit(&mut draft, &Value::Null, "custom", false);
        assert_eq!(first["sources"], json!([["mcp_result",-1,2,0,2,0]]));
        state.invalidate();
        message["content"][0]["content"][1] = json!({"type":"text","text":"unavailable"});
        let mut draft = projected(state, &[message]);
        let retry = state.submit(&mut draft, &Value::Null, "custom", true);
        assert_eq!(retry["sources"], json!([["mcp_result",-1,6,2,0,4]]));
    });
}

#[test]
fn projected_prefix_reuses_numbers_and_removing_notices_does_not_reassign_a_source() {
    let owner = Observer::new(&json!({"inputProfile":true}));
    owner.with(|state| {
        let original = result(33_333);
        attach(state, &original);
        let mut draft = state.begin(false, false, false);
        state.message(&mut draft, 0, &original, Some(0), &[1]);
        state.message(&mut draft, 1, &json!({"role":"user","isMeta":true,"content":"notice"}), Some(1), &[1]);
        state.finish(&mut draft);
        state.submit(&mut draft, &Value::Null, "custom", false);
        state.remove_transients(&[1]);
        let mut next = projected(state, &[original]);
        assert_eq!(next.appended.clone().snapshot("custom", false, &mut Slots::default())["categories"], json!([]));
        let profile = state.submit(&mut next, &Value::Null, "custom", false);
        assert_eq!(profile["categories"], json!([["mcp_result",10000],["protocol",4]]));
        assert_eq!(profile["sources"][0][3], 10000);
        state.changed_boundary();
        let mut next = projected(state, &[result(33_333)]);
        let profile = state.submit(&mut next, &Value::Null, "custom", false);
        assert_eq!(profile["sources"][0][5], 10000);
    });
}
