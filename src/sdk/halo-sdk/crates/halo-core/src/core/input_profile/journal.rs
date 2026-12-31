use super::{Observer, Origin, Recovery, Segments, MAX_ORIGINS, MAX_PARTS};
use serde_json::{json, Value};
use std::collections::BTreeMap;

impl Origin {
    pub(crate) fn input(segments: Segments, skill: Option<i32>) -> Self {
        Self { segments, text: skill.map(|reference| ("skill_body", reference)), ..Self::default() }
    }

    pub(crate) fn directory(message: &Value) -> bool {
        message["role"] == "user" && message["isMeta"] == true
            && message["toolContext"]["baselineAttachment"] == true
    }

    pub(crate) fn journal(&self) -> Option<Value> {
        if let Some((category, _)) = self.text {
            return matches!(category, "summary" | "skill_body" | "skill_reminder")
                .then(|| json!({"v":1,"text":category}));
        }
        if let Some(layout) = &self.recovery {
            return Some(json!({"v":1,"layout":[layout.directory,layout.definitions,layout.embedded_guides]}));
        }
        if !self.results.is_empty() {
            let results: Vec<_> = self.results.iter().map(|(index, (category, _))| json!([index,category])).collect();
            return Some(json!({"v":1,"results":results}));
        }
        self.segments.journal().map(|ranges| json!({"v":1,"ranges":ranges}))
    }

    pub(crate) fn restore(message: &Value, value: &Value, checkpoint: bool) -> Option<Self> {
        if message["role"] != "user" { return None; }
        if value.is_null() {
            return Self::directory(message).then(|| Self::text("mcp_directory"));
        }
        if value["v"] != 1 || value.as_object()?.len() != 2 { return None; }
        let mut origin = Self { historical: true, uncertain: true, ..Self::default() };
        if let Some(layout) = value.get("layout") {
            if !checkpoint || !Self::directory(message) || layout.as_array()?.len() != 3 { return None; }
            let directory = usize::try_from(layout[0].as_u64()?).ok()?;
            let definitions = usize::try_from(layout[1].as_u64()?).ok()?;
            if message["toolContext"]["baseline"]["directory"].as_str()?.len() != directory
                || directory.checked_add(definitions)? > message["content"].as_str()?.len() { return None; }
            let embedded_guides = layout[2].as_u64()?;
            if embedded_guides > definitions as u64 { return None; }
            origin.recovery = Some(Box::new(Recovery { directory, definitions, embedded_guides, ..Recovery::default() }));
        } else if let Some(results) = value.get("results") {
            let blocks = message["content"].as_array()?;
            let results = results.as_array()?;
            if results.is_empty() || results.len() > 1024 || results.len() > blocks.len() { return None; }
            for pair in results {
                let position = usize::try_from(pair[0].as_u64()?).ok()?;
                if pair.as_array()?.len() != 2 || blocks.get(position)?["type"] != "tool_result" { return None; }
                let category = match pair[1].as_str()? {
                    "mcp_result" => "mcp_result", "tool_result" => "tool_result",
                    "mcp_definition" => "mcp_definition", "skill_catalog" => "skill_catalog",
                    "skill_body" => "skill_body", "host" => "host", _ => return None,
                };
                if origin.results.insert(position, (category, 0)).is_some() { return None; }
            }
        } else if let Some(ranges) = value.get("ranges") {
            origin.segments = Segments::restore(ranges, message)?;
        } else {
            let category = match value["text"].as_str()? {
                "summary" if checkpoint && message["content"].is_string() => "summary",
                "skill_reminder" if checkpoint => "skill_reminder",
                "skill_body" => "skill_body",
                _ => return None,
            };
            origin.text = Some((category, 0));
        }
        Some(origin)
    }
}

pub(crate) fn checkpoint(origins: &BTreeMap<usize, Origin>, length: usize) -> Option<Value> {
    if origins.is_empty() || length > MAX_ORIGINS { return None; }
    let mut rows = Vec::new();
    let mut remaining = MAX_PARTS;
    for (&index, origin) in origins {
        if index >= length { return None; }
        remaining = remaining.checked_sub(origin.parts())?;
        if let Some(record) = origin.journal() { rows.push(json!([index,record])); }
    }
    (!rows.is_empty()).then_some(Value::Array(rows))
}

#[derive(Default)]
pub(crate) struct OriginReader {
    parts: usize,
    pub(crate) invalid: usize,
    overflow: usize,
}

impl OriginReader {
    pub(crate) fn read(&mut self, message: &Value, row: &Value, checkpoint: bool) -> Option<Box<Origin>> {
        let Some(origin) = Origin::restore(message, row, checkpoint) else {
            self.invalid += usize::from(!row.is_null());
            return None;
        };
        if self.parts + origin.parts() > MAX_PARTS {
            self.overflow += 1;
            return None;
        }
        self.parts += origin.parts();
        Some(Box::new(origin))
    }

    pub(crate) fn release(&mut self, origin: &Origin) { self.parts -= origin.parts(); }
    pub(crate) fn reset(&mut self) { self.parts = 0; }
    pub(crate) fn report(&self) {
        if self.invalid + self.overflow > 0 {
            tracing::warn!(invalid=self.invalid, overflow=self.overflow, "Ignored invalid or over-budget input origins during history restoration");
        }
    }
}

impl Observer {
    pub(crate) fn checkpoint(&self, length: usize) -> Option<Value> {
        let owner = self.active()?;
        let state = owner.lock().unwrap();
        checkpoint(&state.origins, length)
    }

    pub(crate) fn recorded(&self, index: usize) -> Option<Value> {
        let owner = self.active()?;
        let state = owner.lock().unwrap();
        state.origins.get(&index)?.journal()
    }
}
