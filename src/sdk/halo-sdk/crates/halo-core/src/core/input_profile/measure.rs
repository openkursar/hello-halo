use super::{Carry, Category, Prefix, Segments, Totals};
use crate::core::tokens::estimate_tokens;
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Default, Clone)]
pub(crate) struct Origin {
    pub text: Option<(Category, i32)>,
    pub results: BTreeMap<usize, (Category, i32)>,
    pub images: Vec<(usize, usize)>,
    pub recovery: Option<Box<super::Recovery>>,
    pub segments: Segments,
    pub historical: bool,
    pub seen: bool,
    pub uncertain: bool,
}
impl Origin {
    pub fn text(category: Category) -> Self { Self { text: Some((category, 0)), ..Self::default() } }
    pub fn parts(&self) -> usize { self.results.len() + self.images.len() + self.segments.len() + 1 }
}
fn tokens(text: &str) -> u64 { estimate_tokens(text) as u64 }

impl super::Recovery {
    fn measure(&self, totals: &mut Totals, text: &str) {
        let sections = text.split_at_checked(self.directory).and_then(|(directory, rest)| {
            let rest = if directory.is_empty() || rest.is_empty() { rest } else { rest.strip_prefix('\n')? };
            let (definitions, guides) = rest.split_at_checked(self.definitions)?;
            let guides = if definitions.is_empty() || guides.is_empty() { guides } else { guides.strip_prefix('\n')? };
            Some((directory, definitions, guides))
        });
        let Some((directory, definitions, guides)) = sections else {
            tracing::warn!(index=self.index, "Recovery layout changed; input categories unavailable for this attachment");
            totals.flag("history");
            totals.add("other", 0, tokens(text), Carry::Unknown);
            return;
        };
        totals.add("mcp_directory", 0, tokens(directory), Carry::Unknown);
        let amount = tokens(definitions);
        let embedded = self.embedded_guides.min(amount);
        totals.add("mcp_definition", 0, amount - embedded, Carry::Unknown);
        totals.add("mcp_guide", 0, embedded + tokens(guides), Carry::Unknown);
    }
}

impl Prefix {
    pub(crate) fn system(&mut self, options: &Value, system: &Value, append: Option<&str>, guide: Option<&str>) {
        if self.ready { return; }
        let mut totals = Totals::default();
        let host = options["systemPrompt"].as_str().or(options["systemPrompt"]["append"].as_str()).unwrap_or("");
        let mut segments = Segments::parse(&options["systemPromptSegments"]);
        segments.validate_system();
        let mut base = if let Some(text) = system.as_str() { text } else {
            if let Some(stable) = system[0]["text"].as_str() { totals.add("system", 0, tokens(stable), Carry::Unknown); }
            system[1]["text"].as_str().unwrap_or("")
        };
        if let Some(append) = append.filter(|text| !text.is_empty()) {
            if let Some(rest) = base.strip_suffix(append) {
                if let Some(extra) = append.strip_prefix(host) {
                    segments.measure(&mut totals, host, 0, "system", Carry::First);
                    totals.add("system", 0, tokens(extra), Carry::Unknown);
                } else {
                    totals.flag("invalid_segments");
                    totals.add("unknown", 0, tokens(append), Carry::Unknown);
                }
                base = rest;
            } else if segments.len() > 0 { totals.flag("invalid_segments"); }
        } else if let Some(rest) = base.strip_prefix(host).filter(|_| !host.is_empty()) {
            segments.measure(&mut totals, host, 0, "system", Carry::First);
            base = rest;
        }
        if let Some(guide) = guide {
            if let Some(rest) = base.trim_end_matches('\n').strip_suffix(guide) {
                totals.add("mcp_guide", 0, tokens(guide), Carry::Unknown);
                base = rest;
            }
        }
        totals.add("system", 0, tokens(base), Carry::Unknown);
        self.system = totals;
        self.ready = true;
    }
}

pub(super) fn measure_message(totals: &mut Totals, message: &Value, origin: &Origin, carry: Carry, openai: bool, prompt_tools: bool) {
    let assistant = message["role"] == "assistant";
    let fallback = if assistant { "assistant" } else if message["isMeta"] == true { "reminder" }
        else if origin.historical { "history" } else { "unknown" };
    let text = |totals: &mut Totals, text: &str, block| {
        if let Some(recovery) = &origin.recovery { recovery.measure(totals, text); }
        else if let Some((category, reference)) = origin.text { totals.add(category, reference, tokens(text), carry); }
        else { origin.segments.measure(totals, text, block, fallback, carry); }
    };
    let content = &message["content"];
    if let Some(value) = content.as_str() { text(totals, value, 0); }
    for (position, block) in content.as_array().into_iter().flatten().enumerate() {
        match block["type"].as_str() {
            Some("text") => text(totals, block["text"].as_str().unwrap_or(""), position),
            Some("thinking" | "signature" | "redacted_thinking") => {
                if !openai || prompt_tools {
                    let mut estimate = tokens(block["thinking"].as_str().unwrap_or(""));
                    if !prompt_tools { estimate += tokens(block["signature"].as_str().unwrap_or("")); }
                    if block["type"] == "redacted_thinking" && !prompt_tools { totals.flag("unclassified"); }
                    totals.add("thinking", 0, estimate, carry);
                }
            }
            Some("tool_use") if !prompt_tools => {
                let name = tokens(block["name"].as_str().unwrap_or(""));
                totals.add("tool_input", 0, name + tokens(&crate::js::data::stringify(&block["input"])), carry);
            }
            Some("tool_use") => {}
            Some("tool_result") => {
                let (category, reference) = origin.results.get(&position).copied().unwrap_or_else(|| {
                    totals.flag("history");
                    ("tool_result", 0)
                });
                let content = &block["content"];
                let mut estimate = tokens(content.as_str().unwrap_or(""));
                for (index, part) in content.as_array().into_iter().flatten().enumerate() {
                    match part["type"].as_str() {
                        Some("text") => {
                            let amount = tokens(part["text"].as_str().unwrap_or(""));
                            if origin.images.binary_search(&(position, index)).is_ok() {
                                totals.add(category, reference, amount, Carry::Unknown);
                            } else { estimate += amount; }
                        }
                        Some("image" | "document") => totals.flag("media"),
                        _ => totals.flag("unclassified"),
                    }
                }
                totals.add(category, reference, estimate, carry);
            }
            Some("image" | "document") => totals.flag("media"),
            _ => totals.flag("unclassified"),
        }
    }
    if !openai { totals.add("protocol", 0, 4, Carry::Unknown); }
}
