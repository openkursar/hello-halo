mod journal;
pub(crate) use journal::{checkpoint, OriginReader};
mod segments;
mod totals;
mod measure;
#[cfg(test)]
mod tests;

pub(crate) use segments::Segments;
use super::compact::MessageOrigin;
use measure::measure_message;
pub(crate) use measure::Origin;
use serde_json::{json, Value};
use std::{collections::{BTreeMap, HashMap, HashSet}, sync::{atomic::{AtomicBool, AtomicI32, AtomicUsize, Ordering}, Arc, Mutex}};
use totals::{Carry, Category, Slots, Totals};

const MAX_OWNERS: usize = 128;
const MAX_ORIGINS: usize = 4096;
const MAX_PARTS: usize = 8192;
static OWNERS: AtomicUsize = AtomicUsize::new(0);

#[derive(Default)]
pub(crate) struct Observer {
    enabled: AtomicBool,
    next: AtomicI32,
    current: Mutex<Option<Arc<Mutex<State>>>>,
    prior_request: AtomicBool,
}

impl Observer {
    pub(crate) fn new(options: &Value) -> Arc<Self> {
        Arc::new(Self { enabled: AtomicBool::new(options["inputProfile"] == true), ..Self::default() })
    }
    pub(crate) fn set(&self, enabled: bool) {
        self.enabled.store(enabled, Ordering::Release);
        if !enabled { self.current.lock().unwrap().take(); }
    }
    pub(crate) fn note_request(&self) {
        self.prior_request.store(true, Ordering::Release);
    }
    pub(crate) fn enabled(&self) -> bool { self.enabled.load(Ordering::Acquire) }
    pub(crate) fn active(&self) -> Option<Arc<Mutex<State>>> {
        if !self.enabled() { return None; }
        let mut current = self.current.lock().unwrap();
        if !self.enabled() { return None; }
        if current.is_none() {
            OWNERS.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |n| (n < MAX_OWNERS).then_some(n + 1)).ok()?;
            let mut state = State::default();
            state.prefix.uncertain = self.prior_request.load(Ordering::Acquire);
            *current = Some(Arc::new(Mutex::new(state)));
        }
        current.clone()
    }
    pub(crate) fn with(&self, operation: impl FnOnce(&mut State)) {
        if let Some(state) = self.active() { operation(&mut state.lock().unwrap()); }
    }
    pub(crate) fn bind(&self, frame: &mut Value) -> Option<i32> {
        let active = self.active()?;
        let mut state = active.lock().unwrap();
        let skill = frame["subtype"] == "skill_load";
        let name = frame[if skill {"name"} else {"tool_name"}].as_str()?;
        let scope = frame[if skill {"scope"} else {"mcp_server"}].as_str().unwrap_or("");
        if name.len() > 256 || scope.len() > 256 { return None; }
        let key = (skill, scope.to_owned(), name.to_owned());
        let reference = if let Some(reference) = state.names.get(&key) { *reference }
        else {
            if state.names.len() >= 256 { return None; }
            let reference = self.next.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_sub(1)).ok()? - 1;
            state.names.insert(key, reference);
            reference
        };
        frame["source_ref"] = json!(reference);
        Some(reference)
    }
}

#[derive(Default)]
pub(crate) struct CheckpointOrigins {
    pub messages: Vec<Option<MessageOrigin>>,
    pub recovery: Option<Recovery>,
}

#[derive(Default, Clone)]
pub(crate) struct Recovery {
    pub index: usize,
    pub directory: usize,
    pub definitions: usize,
    pub embedded_guides: u64,
}

#[derive(Default)]
pub(crate) struct State {
    names: HashMap<(bool, String, String), i32>,
    origins: BTreeMap<usize, Origin>,
    parts: usize,
    pub(crate) prefix: Prefix,
    history: Totals,
    transient: Totals,
    format: Option<(bool, bool)>,
    rendered_count: usize,
    rendered: RenderedHistory,
    measured: usize,
    submitted: usize,
    slots: Slots,
    incomplete: bool,
    pub(crate) reminder: Option<usize>,
}
impl Drop for State {
    fn drop(&mut self) { OWNERS.fetch_sub(1, Ordering::Relaxed); }
}

#[derive(Default)]
pub(crate) struct Prefix {
    system: Totals,
    ready: bool,
    definitions: Option<Totals>,
    injected: Vec<Category>,
    mcp: HashSet<String>,
    repaired: bool,
    uncertain: bool,
    system_sent: bool,
}

impl State {
    pub(crate) fn clear(&mut self) {
        self.origins.clear();
        self.parts = 0;
        self.incomplete = false;
        self.submitted = 0;
        self.invalidate();
    }
    pub(crate) fn invalidate(&mut self) {
        self.rendered_count = 0;
        self.history = Totals::default();
        self.transient = Totals::default();
        self.measured = 0;
        self.rendered = RenderedHistory::default();
    }
    pub(crate) fn refresh_catalog(&mut self) {
        self.prefix.ready = false;
        self.prefix.definitions = None;
        self.prefix.mcp.clear();
    }
    pub(crate) fn changed_boundary(&mut self) {
        self.invalidate();
        self.refresh_catalog();
        for origin in self.origins.values_mut() { origin.uncertain = true; }
        self.prefix.system_sent = false;
    }
    pub(crate) fn origins_for_pending(&mut self, index: usize) {
        if !self.origins.contains_key(&index) { self.insert(index, Origin::default()); }
    }
    pub(crate) fn insert(&mut self, index: usize, origin: Origin) {
        if let Some(old) = self.origins.remove(&index) { self.parts -= old.parts(); }
        let size = origin.parts();
        if self.origins.len() >= MAX_ORIGINS || self.parts + size > MAX_PARTS {
            self.incomplete = true;
            return;
        }
        self.parts += size;
        self.origins.insert(index, origin);
    }
    pub(crate) fn results(&mut self, index: usize, message: &Value, results: &[Value], mut bindings: HashMap<String, (Category, i32)>) {
        let mut origin = Origin::default();
        let presentations: HashSet<_> = message["toolContext"]["presentations"].as_array().into_iter().flatten()
            .filter(|item| item["definitions"].as_array().is_some_and(|items| !items.is_empty()))
            .filter_map(|item| item["callId"].as_str()).take(1024).collect();
        for (position, block) in message["content"].as_array().into_iter().flatten().enumerate() {
            if position >= MAX_PARTS { self.incomplete = true; break; }
            let id = block["tool_use_id"].as_str().unwrap_or("");
            if let Some(mut source) = bindings.remove(id) {
                if let Some(result) = results.get(position) {
                    if result["profileReplaced"] == true { source = ("host", 0); }
                    else if result["__haloSdkNativeOutput"] == "skill_listing" { source = ("skill_catalog", 0); }
                }
                if presentations.contains(id) {
                    source = ("mcp_definition", 0);
                }
                if let Some(parts) = block["content"].as_array() {
                    for (index, part) in parts.iter().enumerate() {
                        if part["type"] == "image" {
                            if origin.images.len() == MAX_PARTS { self.incomplete = true; break; }
                            origin.images.push((position, index));
                        }
                    }
                }
                origin.results.insert(position, source);
            }
        }
        self.insert(index, origin);
    }
    pub(crate) fn discard_presentations(&mut self, index: usize) {
        if let Some(origin) = self.origins.get_mut(&index) {
            let before = origin.results.len();
            origin.results.retain(|_, (kind, _)| *kind != "mcp_definition");
            self.parts -= before - origin.results.len();
        }
    }
    pub(crate) fn remove_transients(&mut self, indices: &[usize]) {
        let Some(first) = indices.first() else { return; };
        let previous = self.origins.split_off(first);
        for (index, origin) in previous {
            self.parts -= origin.parts();
            let before = indices.partition_point(|&removed| removed < index);
            if indices.get(before) != Some(&index) { self.insert(index - before, origin); }
        }
        self.submitted -= indices.partition_point(|&removed| removed < self.submitted);
        self.measured -= indices.partition_point(|&removed| removed < self.measured);
        self.rendered_count -= indices.partition_point(|&removed| removed < self.rendered_count);
        self.transient = Totals::default();
    }
    pub(crate) fn compacted(&self, origins: &[Option<MessageOrigin>], mut recovery: Option<Recovery>) -> BTreeMap<usize, Origin> {
        let mut next = BTreeMap::from([(0, Origin::text("summary"))]);
        for (index, origin) in origins.iter().enumerate().skip(1).take(MAX_ORIGINS - 1) {
            if let Some(parts) = recovery.take_if(|parts| parts.index == index) {
                next.insert(index, Origin { recovery: Some(Box::new(parts)), ..Origin::default() });
                continue;
            }
            match origin {
                Some(MessageOrigin::History { index: old }) => {
                    if let Some(mut kept) = self.origins.get(old).cloned() {
                        kept.seen |= *old < self.submitted;
                        next.insert(index, kept);
                    }
                }
                Some(MessageOrigin::Attachment { index: attachment }) if self.reminder == Some(*attachment) => { next.insert(index, Origin::text("skill_reminder")); }
                _ => {}
            }
        }
        next
    }
    pub(crate) fn install(&mut self, origins: BTreeMap<usize, Origin>) {
        self.clear();
        for (index, origin) in origins { self.insert(index, origin); }
    }
    pub(crate) fn assemble(&mut self, memory: bool, skills: bool, eager: &[Value], repaired: bool) {
        self.prefix.injected.clear();
        if memory { self.prefix.injected.push("memory"); }
        if skills { self.prefix.injected.push("skill_catalog"); }
        if self.prefix.definitions.is_none() {
            for entry in eager.iter().filter(|entry| entry["mcpSource"].is_object()) {
                if self.prefix.mcp.len() == 256 { self.incomplete = true; break; }
                if let Some(name) = entry["name"].as_str().filter(|name| name.len() <= 256) { self.prefix.mcp.insert(name.into()); }
            }
        }
        self.prefix.repaired = repaired;
        if repaired { self.invalidate(); }
    }
    pub(crate) fn begin(&mut self, openai: bool, prompt_tools: bool, summary: bool) -> Draft {
        if self.format != Some((openai, prompt_tools)) {
            if self.format.is_some() { self.changed_boundary(); }
            self.format = Some((openai, prompt_tools));
        }
        let mut totals = self.prefix.system.clone();
        if !self.prefix.ready { totals.flag("unclassified"); }
        if self.prefix.system_sent { totals.submitted(); }
        if self.incomplete { totals.flag("overflow"); }
        if self.prefix.repaired { totals.flag("history"); }
        if prompt_tools || openai { totals.flag("transformed"); }
        let cache = !summary && !self.prefix.repaired;
        if cache { totals.include(&self.history); }
        let mut draft = Draft { totals, cache, openai, prompt_tools, summary, ..Draft::default() };
        if prompt_tools && self.prefix.definitions.is_none() { draft.mcp = Some(self.prefix.mcp.clone()); }
        if cache && prompt_tools {
            draft.skip_rendered = self.rendered_count + self.prefix.injected.len();
            draft.rendered = self.rendered;
        }
        draft
    }
    pub(crate) fn message(&mut self, draft: &mut Draft, position: usize, message: &Value, source_index: Option<usize>, transient: &[usize]) {
        if let Some(&category) = self.prefix.injected.get(position) {
            measure_message(&mut draft.totals, message, &Origin::text(category), Carry::Unknown, draft.openai, draft.prompt_tools);
            return;
        }
        let index = source_index.and_then(|index| index.checked_sub(self.prefix.injected.len()));
        let index = index.filter(|_| !self.prefix.repaired);
        if draft.cache && index.is_some_and(|n| n < self.measured) { return; }
        if draft.summary && source_index.is_none() && position + 1 == draft.summary_length {
            measure_message(&mut draft.totals, message, &Origin::text("reminder"), Carry::Unknown, draft.openai, draft.prompt_tools);
            return;
        }
        let origin = index.and_then(|n| self.origins.get(&n));
        let carry = match (index, origin) {
            (_, Some(origin)) if origin.uncertain => Carry::Unknown,
            (Some(n), Some(origin)) if n < self.submitted || origin.seen => Carry::Repeated,
            (_, Some(_)) => Carry::First,
            _ => Carry::Unknown,
        };
        let fallback = if draft.summary && source_index.is_none() { Origin::text("summary") }
            else { Origin { historical: true, ..Origin::default() } };
        let target = if !draft.cache { &mut draft.totals }
            else if index.is_some_and(|n| transient.binary_search(&n).is_ok()) { &mut self.transient }
            else { &mut draft.appended };
        measure_message(target, message, origin.unwrap_or(&fallback), carry, draft.openai, draft.prompt_tools);
        if let Some(index) = index {
            if draft.cache { draft.length = index + 1; }
            else if draft.summary && origin.is_some() && draft.indices.len() < MAX_ORIGINS { draft.indices.push(index); }
        }
    }
    pub(crate) fn finish(&mut self, draft: &mut Draft) {
        if draft.cache {
            self.history.include(&draft.appended);
            draft.totals.include(&draft.appended);
            draft.totals.include(&self.transient);
            self.measured = self.measured.max(draft.length);
            draft.length = self.measured;
        }
    }
    pub(crate) fn submit(&mut self, draft: &mut Draft, body: &Value, basis: &str, retry: bool) -> Value {
        let mut totals = draft.totals.clone();
        if self.prefix.uncertain && !self.prefix.system_sent {
            totals.unconfirmed(&self.prefix.system);
        }
        self.prefix.system_sent = true;
        if draft.cache {
            self.submitted = draft.length;
            self.history.submitted();
        } else if draft.summary {
            for index in &draft.indices {
                if let Some(origin) = self.origins.get_mut(index) { origin.seen = true; }
            }
            self.invalidate();
        }
        draft.totals.submitted();
        if draft.openai {
            let count = body["messages"].as_array().map_or(0, Vec::len);
            totals.add("protocol", 0, count as u64 * 4, Carry::Unknown);
        }
        if draft.prompt_tools {
            let definitions = self.prefix.definitions.get_or_insert_with(|| std::mem::take(&mut draft.declarations));
            totals.include(definitions);
            totals.add("tool_input", 0, draft.rendered.calls, Carry::Unknown);
            totals.add("protocol", 0, draft.rendered.wrappers, Carry::Unknown);
            if draft.rendered.partial { totals.flag("unclassified"); }
            if draft.cache {
                self.rendered = draft.rendered;
                self.rendered_count = draft.length;
            }
        } else {
            let mcp = &self.prefix.mcp;
            let definitions = self.prefix.definitions.get_or_insert_with(|| {
                let mut definitions = Totals::default();
                for tool in body["tools"].as_array().into_iter().flatten() {
                    let name = if draft.openai { &tool["function"]["name"] } else { &tool["name"] };
                    let category = if name.as_str().is_some_and(|n| mcp.contains(n)) { "mcp_definition" } else { "tool_definition" };
                    definitions.add(category, 0, super::tokens::estimate_tokens(&crate::js::stringify(tool)) as u64, Carry::Unknown);
                }
                definitions
            });
            totals.include(definitions);
        }
        totals.snapshot(basis, retry, &mut self.slots)
    }
}

#[derive(Default, Clone, Copy)]
struct RenderedHistory {
    calls: u64,
    wrappers: u64,
    partial: bool,
}

#[derive(Default)]
pub(crate) struct Draft {
    totals: Totals,
    appended: Totals,
    declarations: Totals,
    mcp: Option<HashSet<String>>,
    skip_rendered: usize,
    rendered: RenderedHistory,
    length: usize,
    indices: Vec<usize>,
    cache: bool,
    openai: bool,
    prompt_tools: bool,
    summary: bool,
    pub(crate) summary_length: usize,
}

impl Draft {
    pub(crate) fn declaration(&mut self, name: &str, lines: &[String]) {
        let Some(mcp) = &self.mcp else { return; };
        let category = if mcp.contains(name) { "mcp_definition" } else { "tool_definition" };
        for line in lines {
            self.declarations.add(category, 0, super::tokens::estimate_tokens(line) as u64, Carry::Unknown);
        }
    }
    pub(crate) fn rendered_call(&mut self, index: usize, text: &str) {
        if index >= self.skip_rendered { self.rendered.calls += super::tokens::estimate_tokens(text) as u64; }
    }
    pub(crate) fn rendered_result(&mut self, index: usize, added_bytes: usize, wrapper: impl FnOnce() -> String) {
        if index < self.skip_rendered { return; }
        let text = wrapper();
        self.rendered.wrappers += super::tokens::estimate_tokens(&text) as u64;
        // A template can repeat the content slot. The body was measured only once.
        self.rendered.partial |= added_bytes != text.len();
    }
    pub(crate) fn image_notices(&mut self, notice: &str, count: usize) {
        let tokens = super::tokens::estimate_tokens(notice) as u64 * count as u64;
        self.totals.add("protocol", 0, tokens, Carry::Unknown);
    }
    pub(crate) fn extra(&mut self, category: Category, text: &str) {
        self.totals.add(category, 0, super::tokens::estimate_tokens(text) as u64, Carry::Unknown);
    }
}
