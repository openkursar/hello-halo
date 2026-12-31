use super::totals::{Carry, Category, Totals};
use crate::core::tokens::estimate_tokens;
use serde_json::Value;

#[derive(Clone)]
struct Segment {
    block: usize,
    start: usize,
    end: usize,
    category: Category,
    reference: i32,
}

#[derive(Default, Clone)]
pub(crate) struct Segments {
    ranges: Vec<Segment>,
    invalid: bool,
}

impl Segments {
    pub(super) fn len(&self) -> usize { self.ranges.len() }
    pub(crate) fn parse(value: &Value) -> Self {
        if value.is_null() { return Self::default(); }
        Self::checked(value).unwrap_or(Self { ranges: Vec::new(), invalid: true })
    }

    fn checked(value: &Value) -> Option<Self> {
        let mut result = Self::default();
        let mut last = (0, 0);
        for item in value.as_array()?.iter().take(65) {
            let block = match item.get("block") { None => 0, Some(n) => n.as_u64()? as usize };
            let start = item["start"].as_u64()? as usize;
            let end = item["end"].as_u64()? as usize;
            if (block, start) < last || start >= end || end > u32::MAX as usize || block > u32::MAX as usize || result.ranges.len() == 64 { return None; }
            let reference = match item.get("ref") {
                None => 0,
                Some(n) => i32::try_from(n.as_u64().filter(|n| *n > 0)?).ok()?,
            };
            let category = match item["category"].as_str()? {
                "system" => "system", "user" => "user", "memory" => "memory", "knowledge" => "knowledge",
                "attachment" => "attachment", "collaboration" => "collaboration", "host" => "host",
                "automation" => "automation", "environment" => "environment", "history" => "history",
                _ => return None,
            };
            last = (block, end);
            result.ranges.push(Segment { block, start, end, category, reference });
        }
        Some(result)
    }

    pub(super) fn journal(&self) -> Option<Value> {
        if self.invalid || self.ranges.is_empty() { return None; }
        Some(Value::Array(self.ranges.iter().map(|range| {
            serde_json::json!({"block":range.block,"start":range.start,"end":range.end,"category":range.category})
        }).collect()))
    }

    pub(super) fn restore(value: &Value, message: &Value) -> Option<Self> {
        let ranges = Self::checked(value)?;
        if ranges.ranges.is_empty() || ranges.ranges.iter().any(|range| range.reference != 0) { return None; }
        let payload = if message["content"].is_string() { &message["content"] } else { message };
        ranges.valid(payload).then_some(ranges)
    }

    pub(crate) fn merge(payloads: &[Value], inputs: Vec<Self>) -> Self {
        if inputs.len() == 1 { return inputs.into_iter().next().unwrap(); }
        let strings = payloads.iter().all(Value::is_string);
        let mut result = Self::default();
        let (mut block, mut offset) = (0, 0);
        for (payload, input) in payloads.iter().zip(inputs) {
            if input.invalid || result.ranges.len() + input.ranges.len() > 64 {
                return Self { ranges: Vec::new(), invalid: true };
            }
            for mut segment in input.ranges {
                segment.block += block;
                segment.start += offset;
                segment.end += offset;
                result.ranges.push(segment);
            }
            if strings { offset += crate::js::utf16_len(payload.as_str().unwrap()) + 2; }
            else { block += payload["content"].as_array().map_or(1, Vec::len); }
        }
        result
    }

    fn valid(&self, payload: &Value) -> bool {
        let mut last = None;
        let mut length = 0;
        for segment in &self.ranges {
            if last == Some(segment.block) {
                if segment.end > length { return false; }
                continue;
            }
            last = Some(segment.block);
            let text = if let Some(text) = payload.as_str() {
                (segment.block == 0).then_some(text)
            } else {
                payload["content"].get(segment.block).filter(|block| block["type"] == "text").and_then(|block| block["text"].as_str())
            };
            let Some(text) = text else { return false; };
            length = crate::js::utf16_len(text);
            if segment.end > length { return false; }
        }
        true
    }

    fn parts(&self, text: &str, block: usize) -> Option<Vec<(Option<Category>, i32, u64)>> {
        let mut parts = Vec::new();
        let mut chars = text.char_indices();
        let (mut units, mut byte) = (0, 0);
        for segment in self.ranges.iter().filter(|range| range.block == block) {
            for (end, category, reference) in [(segment.start, None, 0), (segment.end, Some(segment.category), segment.reference)] {
                let start = byte;
                while units < end {
                    let (index, ch) = chars.next()?;
                    units += ch.len_utf16();
                    byte = index + ch.len_utf8();
                }
                if units != end { return None; }
                if start < byte { parts.push((category, reference, estimate_tokens(&text[start..byte]) as u64)); }
            }
        }
        if byte < text.len() { parts.push((None, 0, estimate_tokens(&text[byte..]) as u64)); }
        Some(parts)
    }

    pub(super) fn measure(&self, totals: &mut Totals, text: &str, block: usize, fallback: Category, carry: Carry) {
        if !self.invalid && self.ranges.is_empty() {
            if fallback == "history" && !text.is_empty() { totals.flag("history"); }
            totals.add(fallback, 0, estimate_tokens(text) as u64, carry);
        } else if let Some(parts) = (!self.invalid).then(|| self.parts(text, block)).flatten() {
            for (kind, reference, tokens) in parts {
                if kind.is_none() && fallback == "history" { totals.flag("history"); }
                totals.add(kind.unwrap_or(fallback), reference, tokens, carry);
            }
        } else {
            totals.flag("invalid_segments");
            totals.add(if fallback == "history" { "history" } else { "unknown" }, 0, estimate_tokens(text) as u64, Carry::Unknown);
        }
    }

    pub(super) fn validate_system(&mut self) {
        if self.ranges.iter().any(|segment| segment.block != 0) { self.invalid = true; }
    }

    pub(crate) fn validate(&mut self, payload: &Value) {
        if !self.valid(payload) { self.invalid = true; self.ranges.clear(); }
    }
}
