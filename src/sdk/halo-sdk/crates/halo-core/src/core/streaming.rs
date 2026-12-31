use crate::{
    error::{Error, Result},
    harness::{ResolvedHarness, TextId},
    js::utf16_len,
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{Arc, Mutex},
};

struct Block {
    content: Value,
    parts: String,
    signatures: String,
    frame: Option<Value>,
}

pub struct Accumulator {
    blocks: BTreeMap<u64, Block>,
    pub unreadable: HashMap<String, String>,
    pub format_rejections: HashSet<String>,
    pub format_fingerprints: HashMap<String, String>,
    pub id: String,
    pub model: String,
    pub response_id: String,
    pub usage: Value,
    pub stop: Option<String>,
    /// What the provider said about why it stopped, when it said anything.
    pub stop_details: Option<Value>,
    pub unreadable_tool_call: Option<String>,
    initial_stop: Option<String>,
    message_started: bool,
    response_completed: bool,
    highest: Option<u64>,
    session: String,
    initial_model: String,
    pub committed: usize,
    pub discovery: Option<Arc<Mutex<super::tool_context::State>>>,
    deferred: HashSet<u64>,
    metadata_budget: super::tool_context::history::RecordBudget,
    harness: Arc<ResolvedHarness>,
}

impl Accumulator {
    pub fn new(session: &str, model: &str) -> Self {
        Self::new_with_harness(session, model, crate::harness::baseline())
    }
    pub fn new_with_harness(session: &str, model: &str, harness: Arc<ResolvedHarness>) -> Self {
        Self {
            blocks: Default::default(),
            unreadable: Default::default(),
            format_rejections: Default::default(),
            format_fingerprints: Default::default(),
            id: uuid::Uuid::new_v4().to_string(),
            model: model.into(),
            response_id: uuid::Uuid::new_v4().to_string(),
            usage: json!({"input_tokens":0,"output_tokens":0}),
            stop: Some("end_turn".into()),
            stop_details: None,
            unreadable_tool_call: None,
            initial_stop: None,
            message_started: false,
            response_completed: false,
            highest: None,
            session: session.into(),
            initial_model: model.into(),
            committed: 0,
            discovery: None,
            deferred: HashSet::new(),
            metadata_budget: Default::default(),
            harness,
        }
    }
    pub fn reset(&mut self) -> Result<()> {
        if self.committed > 0 {
            return Err(Error::template(
                "PROVIDER_ERROR",
                TextId::ContextStreamReplayStopped,
                &[],
            ));
        }
        let discovery = self.discovery.clone();
        *self = Self::new_with_harness(&self.session, &self.initial_model, self.harness.clone());
        self.discovery = discovery;
        Ok(())
    }
    pub fn accept(&mut self, event: &Value) -> Result<Option<Value>> {
        let kind = event["type"].as_str().unwrap_or("");
        let index = event["index"].as_u64().unwrap_or(0);
        if kind.ends_with("_delta")
            && event.get("index").is_some()
            && self
                .blocks
                .get(&index)
                .is_some_and(|block| block.frame.is_some())
        {
            return Err(Error::template(
                "PROVIDER_ERROR",
                TextId::ContextStreamChangedBlock,
                &[],
            ));
        }
        match kind {
            "message_start" => {
                if self.message_started || !self.blocks.is_empty() {
                    return Err(Error::template(
                        "PROVIDER_ERROR",
                        TextId::ContextStreamRestartedMessage,
                        &[],
                    ));
                }
                self.message_started = true;
                if let Some(id) = event["id"].as_str().filter(|s| !s.is_empty()) {
                    self.id = id.into();
                }
                self.model = event["model"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&self.initial_model)
                    .into();
                self.usage = event
                    .get("usage")
                    .filter(|v| v.is_object())
                    .cloned()
                    .unwrap_or(json!({}));
                self.initial_stop = event["stopReason"].as_str().map(str::to_owned);
            }
            "content_block_start" => {
                if self.highest.is_some_and(|highest| index <= highest)
                    || self.blocks.contains_key(&index)
                    || (event["content_block"]["type"] == "tool_use"
                        && self.blocks.values().any(|block| {
                            block.content["type"] == "tool_use"
                                && block.content["id"] == event["content_block"]["id"]
                        }))
                {
                    return Err(Error::template(
                        "PROVIDER_ERROR",
                        TextId::ContextStreamReorderedBlock,
                        &[],
                    ));
                }
                self.highest = Some(index);
                self.blocks.insert(
                    index,
                    Block {
                        content: event["content_block"].clone(),
                        parts: String::new(),
                        signatures: String::new(),
                        frame: None,
                    },
                );
                if self.discovery.is_some()
                    && event["content_block"]["type"] == "tool_use"
                    && event["content_block"]["name"] == "CallTool"
                {
                    self.deferred.insert(index);
                }
            }
            "text_delta" | "thinking_delta" | "reasoning_delta" => {
                if !self.blocks.contains_key(&index) {
                    if self.highest.is_some_and(|highest| index <= highest) {
                        return Err(Error::template(
                            "PROVIDER_ERROR",
                            TextId::ContextStreamReorderedImplicit,
                            &[],
                        ));
                    }
                    self.highest = Some(index);
                    self.blocks.insert(
                        index,
                        Block {
                            content: if kind == "text_delta" {
                                json!({"type":"text","text":""})
                            } else {
                                json!({"type":"thinking","thinking":""})
                            },
                            parts: String::new(),
                            signatures: String::new(),
                            frame: None,
                        },
                    );
                }
                let field = match kind {
                    "text_delta" => "text",
                    "thinking_delta" => "thinking",
                    _ => "reasoning",
                };
                self.blocks
                    .get_mut(&index)
                    .unwrap()
                    .parts
                    .push_str(event[field].as_str().unwrap_or(""));
            }
            "signature_delta" => {
                if let Some(block) = self.blocks.get_mut(&index) {
                    block
                        .signatures
                        .push_str(event["signature"].as_str().unwrap_or(""));
                }
            }
            "input_json_delta" => {
                if let Some(block) = self.blocks.get_mut(&index) {
                    let part = event["partialJson"].as_str().unwrap_or("");
                    let limit = super::tool_context::invocation::MAX_INPUT_BYTES;
                    if self.discovery.is_some() && block.content["name"] == "CallTool" {
                        if block.parts.len() <= limit {
                            let mut end = part.len().min(limit + 1 - block.parts.len());
                            while !part.is_char_boundary(end) { end -= 1; }
                            block.parts.push_str(&part[..end]);
                            if end < part.len() {
                                while block.parts.len() <= limit { block.parts.push(' '); }
                            }
                        }
                    } else {
                        block.parts.push_str(part);
                    }
                }
            }
            "content_block_stop" => return self.finish_block(index),
            "message_delta" => {
                if let Some(reason) = event["stopReason"].as_str().filter(|s| !s.is_empty()) {
                    self.stop = Some(reason.into());
                    self.response_completed = true;
                }
                if let Some(details) = event.get("stopDetails").filter(|value| value.is_object()) {
                    self.stop_details = Some(details.clone());
                }
                if let Some(usage) = event["usage"].as_object() {
                    for key in [
                        "input_tokens",
                        "output_tokens",
                        "cache_read_input_tokens",
                        "cache_creation_input_tokens",
                    ] {
                        if let Some(value) = usage.get(key).filter(|value| !value.is_null()) {
                            self.usage[key] = value.clone();
                        }
                    }
                }
            }
            "message_stop" => {
                self.response_completed = true;
                self.unreadable_tool_call = event["unreadableToolCall"].as_str().map(str::to_owned)
            }
            "error" => {
                return Err(Error::new(
                    "PROVIDER_ERROR",
                    event["message"]
                        .as_str()
                        .unwrap_or_else(|| self.harness.text(TextId::ContextStreamUnknownError)),
                ))
            }
            _ => {}
        }
        Ok(None)
    }
    fn finish_block(&mut self, index: u64) -> Result<Option<Value>> {
        let Some(block) = self
            .blocks
            .get_mut(&index)
            .filter(|block| block.frame.is_none())
        else {
            return Ok(None);
        };
        match block.content["type"].as_str() {
            Some("text") => {
                block.content["text"] = json!(format!(
                    "{}{}",
                    block.content["text"].as_str().unwrap_or(""),
                    block.parts
                ))
            }
            Some("thinking") => {
                block.content["thinking"] = json!(format!(
                    "{}{}",
                    block.content["thinking"].as_str().unwrap_or(""),
                    block.parts
                ));
                let signature = format!(
                    "{}{}",
                    block.content["signature"].as_str().unwrap_or(""),
                    block.signatures
                );
                if !signature.is_empty() {
                    block.content["signature"] = json!(signature);
                }
            }
            Some("tool_use") if !block.parts.is_empty() && !(self.discovery.is_some() && block.content["name"] == "CallTool") => {
                let parsed = match crate::js::json::parse_data(&block.parts) {
                    Ok(value) => Ok(value),
                    Err(error) if matches!(error.code.as_str(), "JSON_SYNTAX" | "JSON_DOMAIN") => {
                        Err(error.render_for(&self.harness))
                    }
                    Err(error) => return Err(error),
                }
                .and_then(|value| {
                    if value.is_object() {
                        Ok(value)
                    } else {
                        Err(self.harness.text(TextId::ContextToolsNotJsonObject).into())
                    }
                });
                match parsed {
                    Ok(input) => block.content["input"] = input,
                    Err(reason) => {
                        let echo = if utf16_len(&block.parts) > 300 {
                            self.harness.render(
                                TextId::ContextToolsArgumentEcho,
                                &[("arguments", &crate::js::utf16_prefix(&block.parts, 300))],
                            )
                        } else {
                            block.parts.clone()
                        };
                        self.unreadable.insert(
                            block.content["id"].as_str().unwrap_or("").into(),
                            self.harness.render(
                                TextId::ContextToolsUnreadableArguments,
                                &[("reason", &reason), ("echo", &echo)],
                            ),
                        );
                        tracing::warn!(tool=%block.content["name"],tool_use_id=%block.content["id"],"Tool call dropped: arguments were not a JSON object");
                    }
                }
            }
            _ => {}
        }
        block.signatures.clear();
        let mut record = None;
        if block.content["type"] == "tool_use" {
            if let Some(discovery) = &self.discovery {
                let mut metadata = json!({"version":2});
                if !self
                    .unreadable
                    .contains_key(block.content["id"].as_str().unwrap_or(""))
                {
                    let (normalized, origin, error, format_rejection) = discovery.lock().unwrap().normalize_raw(
                        &block.content,
                        (!block.parts.is_empty()).then_some(block.parts.as_str()),
                    );
                    if format_rejection {
                        let id = block.content["id"].as_str().unwrap_or("").to_owned();
                        let source = if block.parts.is_empty() { crate::js::stringify(&block.content["input"]) } else { block.parts.clone() };
                        self.format_fingerprints.insert(id.clone(), super::stagnation::content_digest(&source));
                        self.format_rejections.insert(id);
                    }
                    block.content = normalized;
                    if let Some(error) = error {
                        self.unreadable
                            .insert(block.content["id"].as_str().unwrap_or("").into(), error);
                        metadata["rejectedCalls"] =
                            json!([{"id":block.content["id"],"name":block.content["name"]}]);
                    }
                    if let Some(origin) = origin {
                        metadata["calls"] = json!([origin]);
                    } else if metadata.get("rejectedCalls").is_none() {
                        metadata["directCalls"] =
                            json!([{"id":block.content["id"],"name":block.content["name"]}]);
                    }
                } else {
                    metadata["rejectedCalls"] =
                        json!([{"id":block.content["id"],"name":block.content["name"]}]);
                }
                record = Some(metadata);
            }
        }
        block.parts.clear();
        let mut frame = super::loop_runtime::assistant(
            &self.session,
            &self.id,
            &self.model,
            vec![block.content.clone()],
            &self.usage,
            self.initial_stop.as_deref(),
        );
        if let Some(record) = record {
            self.metadata_budget.admit(&record)?;
            frame["message"]["toolContext"] = record;
        }
        block.frame = Some(frame.clone());
        Ok(Some(frame))
    }
    pub fn finish(&mut self) -> Result<Vec<Value>> {
        if self.blocks.is_empty() && !self.response_completed {
            tracing::warn!(session_id=%self.session,model=%self.model,"Model response ended without content or a completion signal");
            return Err(Error::template("PROVIDER_ERROR", TextId::ProvidersStreamMissingAnthropicEnd, &[]));
        }
        let mut frames = Vec::new();
        for index in self.blocks.keys().copied().collect::<Vec<_>>() {
            if let Some(frame) = self.finish_block(index)? {
                frames.push(frame);
            }
        }
        Ok(frames)
    }
    pub(crate) fn output_estimate(&self) -> u64 {
        self.blocks.values().map(|block| super::tokens::output_tokens(&block.content)).sum()
    }
    pub fn content(&self) -> Vec<Value> {
        self.blocks
            .values()
            .take_while(|block| block.frame.is_some())
            .map(|block| block.content.clone())
            .collect()
    }
    pub fn needs_response_recovery(&self) -> bool {
        self.unreadable_tool_call.is_none() && match self.stop.as_deref() {
            Some("tool_use") => !self.blocks.values().any(|block| block.content["type"] == "tool_use"),
            _ => false,
        }
    }
    pub fn has_no_answer_or_call(&self) -> bool {
        self.blocks.values().all(|block| match block.content["type"].as_str() {
                Some("thinking") => true,
                Some("text") => crate::js::trim_js(block.content["text"].as_str().unwrap_or("")).is_empty(),
                _ => false,
            })
    }
    pub fn has_reported_usage(&self) -> bool {
        ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]
            .iter()
            .any(|key| self.usage[key].as_f64().is_some_and(|value| value.is_finite() && value > 0.0))
    }
    pub fn tool_context_record(&self, count: usize) -> Result<Option<Value>> {
        super::tool_context::history::merge_records(
            self.blocks.values().take(count).filter_map(|block| {
                block.frame.as_ref()?.get("message")?.get("toolContext")
            }),
        )
    }
    pub fn visible_event(&self, event: &Value) -> bool {
        event["index"].as_u64().is_none_or(|index| {
            !self.deferred.contains(&index) || event["type"] == "content_block_stop"
        })
    }
    pub fn deferred_events(&self, frame: &Value) -> Vec<Value> {
        let Some((index, _)) = self.blocks.iter().find(|(_, block)| {
            block
                .frame
                .as_ref()
                .is_some_and(|candidate| candidate["uuid"] == frame["uuid"])
        }) else {
            return vec![];
        };
        if !self.deferred.contains(index) {
            return vec![];
        }
        let block = &frame["message"]["content"][0];
        if block["type"] != "tool_use" {
            return vec![];
        }
        let mut start = block.clone();
        start["input"] = json!({});
        vec![
            json!({"type":"content_block_start","index":index,"content_block":start}),
            json!({"type":"input_json_delta","index":index,"partialJson":crate::js::stringify(&block["input"])}),
        ]
    }
    pub fn frames_to_commit(&self, complete: bool) -> Vec<Value> {
        let prefix: Vec<_> = self
            .blocks
            .values()
            .take_while(|block| block.frame.is_some())
            .collect();
        if !complete
            && self.committed == 0
            && !prefix
                .iter()
                .any(|block| block.content["type"] == "tool_use")
        {
            return vec![];
        }
        prefix
            .into_iter()
            .skip(self.committed)
            .map(|block| block.frame.as_ref().unwrap().clone())
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn completed_blocks_are_committed_once_and_provider_ids_do_not_define_attempt_identity() {
        let mut stream = Accumulator::new("session", "fixture");
        stream.accept(&json!({"type":"message_start","id":"reused-provider-id","model":"fixture"})).unwrap();
        for (index, id) in [(0,"one"),(1,"two")] {
            stream.accept(&json!({"type":"content_block_start","index":index,"content_block":{"type":"tool_use","id":id,"name":"Read","input":{"file_path":format!("/{id}")}}})).unwrap();
            stream.accept(&json!({"type":"content_block_stop","index":index})).unwrap();
            let pending = stream.frames_to_commit(false);
            assert_eq!(pending.len(),1);
            assert_eq!(pending[0]["message"]["content"][0]["id"],id);
            stream.committed += pending.len();
            assert!(stream.frames_to_commit(false).is_empty());
        }
        assert_eq!(stream.content().len(),2);
        assert!(stream.frames_to_commit(true).is_empty());
        let mut next = Accumulator::new("session", "fixture");
        next.accept(&json!({"type":"message_start","id":"reused-provider-id","model":"fixture"})).unwrap();
        assert_eq!(stream.id,next.id);
        assert_ne!(stream.response_id,next.response_id);
    }

    #[test]
    fn a_refusal_keeps_the_providers_explanation() {
        let mut stream = Accumulator::new("session", "fixture");
        stream.accept(&json!({"type":"message_start","id":"refused","model":"fixture"})).unwrap();
        stream.accept(&json!({
            "type":"message_delta",
            "stopReason":"refusal",
            "stopDetails":{"type":"refusal","category":"cyber","explanation":"Benign security work can also trigger this."}
        })).unwrap();
        stream.finish().unwrap();
        assert_eq!(stream.stop.as_deref(), Some("refusal"));
        assert_eq!(stream.stop_details.as_ref().unwrap()["category"], "cyber");
        assert_eq!(stream.stop_details.as_ref().unwrap()["explanation"], "Benign security work can also trigger this.");
    }

    #[test]
    fn completed_end_turn_does_not_require_answer_text() {
        for content in [
            vec![],
            vec![json!({"type":"text","text":" \t\n\u{00a0}"})],
            vec![json!({"type":"thinking","thinking":"Considering the fixture."})],
        ] {
            let mut stream = Accumulator::new("session", "fixture");
            stream.accept(&json!({"type":"message_start","id":"complete","model":"fixture"})).unwrap();
            for (index, block) in content.iter().enumerate() {
                stream.accept(&json!({"type":"content_block_start","index":index,"content_block":block})).unwrap();
                stream.accept(&json!({"type":"content_block_stop","index":index})).unwrap();
            }
            stream.accept(&json!({"type":"message_delta","stopReason":"end_turn"})).unwrap();
            stream.finish().unwrap();
            assert!(stream.has_no_answer_or_call());
            assert!(!stream.needs_response_recovery());
            assert_eq!(stream.content(), content);
        }
    }

    #[test]
    fn content_free_responses_require_a_completion_signal() {
        for events in [
            vec![],
            vec![json!({"type":"message_start","id":"unfinished"})],
            vec![json!({"type":"message_delta","usage":{"output_tokens":1}})],
        ] {
            let mut stream = Accumulator::new("session", "fixture");
            for event in events { stream.accept(&event).unwrap(); }
            assert_eq!(stream.finish().unwrap_err().code, "PROVIDER_ERROR");
        }
        for event in [json!({"type":"message_delta","stopReason":"end_turn"}), json!({"type":"message_stop"})] {
            let mut stream = Accumulator::new("session", "fixture");
            stream.accept(&event).unwrap();
            assert!(stream.finish().unwrap().is_empty());
            stream.reset().unwrap();
            assert!(stream.finish().is_err());
        }
        let mut stream = Accumulator::new("session", "fixture");
        stream.accept(&json!({"type":"text_delta","index":0,"text":"Legacy response."})).unwrap();
        assert_eq!(stream.finish().unwrap()[0]["message"]["content"][0]["text"], "Legacy response.");
    }

    #[test]
    fn tool_use_without_a_call_still_requires_recovery() {
        let mut stream = Accumulator::new("session", "fixture");
        stream.accept(&json!({"type":"message_delta","stopReason":"tool_use"})).unwrap();
        assert!(stream.needs_response_recovery());
        stream.accept(&json!({"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"read","name":"Read","input":{}}})).unwrap();
        stream.accept(&json!({"type":"content_block_stop","index":0})).unwrap();
        assert!(!stream.needs_response_recovery());
    }

    #[test]
    fn grouped_tool_context_refuses_overflow_without_replacing_prior_metadata() {
        let mut stream = Accumulator::new("session", "fixture");
        for (index, id) in [(0,"one"),(1,"two")] {
            let input = json!({"data":"x".repeat(4 * 1024 * 1024)});
            let context = json!({"version":1,"calls":[{"id":id,"definitionVersion":"fixture-version","input":{"tool":"mcp__fixture__write","arguments":crate::js::stringify(&input)}}]});
            assert!(crate::js::stringify(&context).len() < 8 * 1024 * 1024);
            stream.blocks.insert(index, Block {
                content: json!({"type":"tool_use","id":id,"name":"mcp__fixture__write","input":input}),
                parts: String::new(), signatures: String::new(),
                frame: Some(json!({"message":{"toolContext":context}})),
            });
        }
        assert_eq!(stream.tool_context_record(1).unwrap().unwrap()["calls"][0]["id"],"one");
        assert!(stream.tool_context_record(2).is_err(), "a grouped assistant record must refuse metadata beyond the restoration budget");
        assert_eq!(stream.tool_context_record(1).unwrap().unwrap()["calls"][0]["id"],"one");
        stream.blocks.remove(&1);
        stream.blocks.insert(1, Block { content: json!({"type":"text","text":"Retained after refusal."}), parts: String::new(), signatures: String::new(), frame: Some(json!({"message":{"content":[{"type":"text","text":"Retained after refusal."}]}})) });
        let record = stream.tool_context_record(2).unwrap().unwrap();
        assert_eq!(record["calls"].as_array().unwrap().len(),1);
        assert_eq!(record["calls"][0]["id"],"one");
    }

    #[test]
    fn overflowing_block_never_becomes_eligible_for_tool_admission() {
        let mut stream = Accumulator::new("session", "fixture");
        stream.discovery = Some(Arc::new(Mutex::new(super::super::tool_context::State::new(
            &[], &json!({"services":{}}), 32768, 50000.0, &[], false,
        ).unwrap())));
        for index in 0..2 {
            stream.accept(&json!({"type":"content_block_start","index":index,"content_block":{
                "type":"tool_use","id":format!("{index}{}", "x".repeat(4 * 1024 * 1024)),"name":"write","input":{}
            }})).unwrap();
            let finished = stream.accept(&json!({"type":"content_block_stop","index":index}));
            if index == 0 {
                assert!(finished.unwrap().is_some());
                assert_eq!(stream.frames_to_commit(false).len(), 1);
                stream.committed = 1;
            } else {
                assert!(finished.is_err());
                assert!(stream.frames_to_commit(false).is_empty());
                assert_eq!(stream.content().len(), 1);
                assert!(stream.tool_context_record(1).unwrap().is_some());
                assert!(stream.reset().is_err(), "a completed effect must never become replayable");
            }
        }
    }

    #[test]
    fn oversized_complete_metadata_is_rejected_before_retention() {
        let mut stream = Accumulator::new("session", "fixture");
        let context = json!({"version":1,"calls":[{"id":"large","definitionVersion":"fixture-version","input":{"tool":"mcp__fixture__write","arguments":crate::js::stringify(&json!({"data":"x".repeat(8 * 1024 * 1024)}))}}]});
        stream.blocks.insert(0, Block { content: Value::Null, parts: String::new(), signatures: String::new(), frame: Some(json!({"message":{"toolContext":context}})) });
        assert!(stream.tool_context_record(1).is_err(), "an oversized complete assistant record must not enter retained history");
        assert_eq!(stream.committed,0);
    }

    #[test]
    fn text_only_full_response_uses_one_completed_frame() {
        let mut stream = Accumulator::new("session", "fixture");
        stream.accept(&json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":"done"}})).unwrap();
        stream.accept(&json!({"type":"content_block_stop","index":0})).unwrap();
        assert!(stream.frames_to_commit(false).is_empty());
        let frames = stream.frames_to_commit(true);
        assert_eq!(frames.len(),1);
        assert_eq!(frames[0]["message"]["content"],json!([{"type":"text","text":"done"}]));
        stream.committed += 1;
        assert!(stream.frames_to_commit(true).is_empty());
    }

    #[test]
    fn interleaved_completion_waits_for_earlier_blocks_and_preserves_signatures() {
        let mut stream = Accumulator::new("session", "fixture");
        stream.accept(&json!({"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"begin","signature":"a"}})).unwrap();
        stream.accept(&json!({"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tool","name":"Read","input":{}}})).unwrap();
        stream
            .accept(&json!({"type":"content_block_stop","index":1}))
            .unwrap();
        assert!(stream.frames_to_commit(false).is_empty());
        stream
            .accept(&json!({"type":"signature_delta","index":0,"signature":"b"}))
            .unwrap();
        stream
            .accept(&json!({"type":"signature_delta","index":0,"signature":"c"}))
            .unwrap();
        stream
            .accept(&json!({"type":"content_block_stop","index":0}))
            .unwrap();
        assert_eq!(stream.frames_to_commit(false).len(), 2);
        assert_eq!(stream.content()[0]["signature"], "abc");
        assert!(stream
            .accept(&json!({"type":"thinking_delta","index":0,"thinking":"late"}))
            .is_err());
    }
    #[test]
    fn failed_text_attempts_are_not_durable_and_legacy_calls_wait_for_end() {
        let mut stream = Accumulator::new("session", "fixture");
        stream
            .accept(&json!({"type":"text_delta","index":0,"text":"discard on retry"}))
            .unwrap();
        stream
            .accept(&json!({"type":"content_block_stop","index":0}))
            .unwrap();
        assert!(stream.frames_to_commit(false).is_empty());
        stream.reset().unwrap();
        stream.accept(&json!({"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tool","name":"Read","input":{}}})).unwrap();
        assert!(stream.frames_to_commit(false).is_empty());
        stream.finish().unwrap();
        assert_eq!(stream.frames_to_commit(true).len(), 1);
    }
}
