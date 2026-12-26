use super::transport::serialize_model_request;
use crate::{harness::{ResolvedHarness, TextId}, js::data};
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

pub(super) struct MediaBudget {
    pub limit: usize,
    notice: String,
    audio_notice: String,
    reductions: u8,
}

impl MediaBudget {
    pub fn new(limit: usize, harness: &ResolvedHarness) -> Self {
        Self { limit, notice: harness.text(TextId::ProvidersHttpImageOmitted).into(),
            audio_notice: harness.text(TextId::ProvidersHttpAudioOmitted).into(), reductions: 0 }
    }

    pub fn fit(&self, body: &mut Value, bytes: usize, cancel: &CancellationToken) -> Option<String> {
        let mut remaining = bytes;
        let mut omitted = 0;
        for (_, block) in removable_media(body).1 {
            if cancel.is_cancelled() || remaining <= self.limit { break; }
            let saved = self.replace(block);
            remaining -= saved;
            omitted += usize::from(saved > 0);
        }
        if remaining > self.limit { return None; }
        let encoded = serialize_model_request(body);
        tracing::warn!(bytes, omitted, sent_bytes = encoded.len(), limit = self.limit, "Anthropic request exceeded byte limit; omitted older media");
        (encoded.len() <= self.limit).then_some(encoded)
    }

    pub fn reduce(&mut self, body: &mut Value, cancel: &CancellationToken) -> bool {
        if self.reductions >= 3 { return false; }
        let (latest, media) = removable_media(body);
        let history = media.partition_point(|(message, _)| *message < latest);
        // Protect the latest batch until older messages have been exhausted.
        let count = match (self.reductions, history) {
            (2, _) => media.len(),
            (_, 0) => media.len().div_ceil(2),
            (0, n) => n.div_ceil(2),
            _ => history,
        };
        let mut omitted = 0;
        for (_, block) in media.into_iter().take(count) {
            if cancel.is_cancelled() { return false; }
            omitted += usize::from(self.replace(block) > 0);
        }
        if omitted == 0 { return false; }
        self.reductions += 1;
        tracing::warn!(omitted, reduction = self.reductions, "Anthropic HTTP 413; omitted older media for retry");
        true
    }

    fn replace(&self, block: &mut Value) -> usize {
        let text = if block["type"] == "audio" { &self.audio_notice } else { &self.notice };
        let mut notice = json!({"type":"text","text":text});
        if let Some(cache) = block.get("cache_control") {
            notice["cache_control"] = cache.clone();
        }
        // Valid base64 needs no JSON escaping. Measure the envelope without copying
        // the payload; retain exact wire sizing for noncanonical input too.
        let payload = block["source"]["data"].take();
        let text = payload.as_str().unwrap();
        let encoded_len = if text.bytes().any(|b| b < 32 || matches!(b, b'"' | b'\\')) {
            data::stringify(&payload).len()
        } else {
            text.len() + 2
        };
        let original = data::stringify(block).len() - "null".len() + encoded_len;
        let saved = original.saturating_sub(data::stringify(&notice).len());
        if saved > 0 {
            *block = notice;
        } else {
            block["source"]["data"] = payload;
        }
        saved
    }
}

fn removable_media(body: &mut Value) -> (usize, Vec<(usize, &mut Value)>) {
    let mut media = Vec::new();
    let mut protected = [None, None];
    for (index, message) in body["messages"].as_array_mut().into_iter().flatten().enumerate() {
        for block in message["content"].as_array_mut().into_iter().flatten() {
            let content = if block["type"] == "tool_result" {
                let Some(content) = block["content"].as_array_mut() else { continue; };
                content.as_mut_slice()
            } else {
                std::slice::from_mut(block)
            };
            for item in content {
                if matches!(item["type"].as_str(), Some("image" | "audio")) && item["source"]["type"] == "base64" && item["source"]["data"].is_string() {
                    protected[usize::from(item["type"] == "audio")] = Some(media.len());
                    media.push((index, item));
                }
            }
        }
    }
    let latest = media.last().map_or(0, |entry| entry.0);
    protected.sort_unstable();
    for index in protected.into_iter().rev().flatten() { media.remove(index); }
    (latest, media)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_wire_limit_preserves_cache_and_one_more_byte_removes_only_the_next_image() {
        let harness = crate::harness::baseline();
        let cancel = CancellationToken::new();
        let image = json!({"type":"image","source":{"type":"base64","data":"a".repeat(128)},"cache_control":{"type":"ephemeral"}});
        let body = json!({"messages":[{"role":"user","content":[
            {"type":"text","text":"测试🖼️\n"}, image, {"type":"image","source":{"type":"url","url":"https://example.com"}},
            {"type":"tool_result","tool_use_id":"result","content":[image,image]}
        ]}],"stream":true});
        let bytes = serialize_model_request(&body).len();
        let mut expected = body.clone();
        let notice = json!({"type":"text","text":"[Image omitted to fit the request size limit.]","cache_control":{"type":"ephemeral"}});
        expected["messages"][0]["content"][1] = notice.clone();
        let limit = serialize_model_request(&expected).len();
        let fit = |limit| MediaBudget::new(limit, &harness).fit(&mut body.clone(), bytes, &cancel);
        assert_eq!(fit(limit).unwrap(), serialize_model_request(&expected));
        expected["messages"][0]["content"][3]["content"][0] = notice;
        assert_eq!(fit(limit - 1).unwrap(), serialize_model_request(&expected));
        assert!(fit(serialize_model_request(&expected).len() - 1).is_none());
    }

    #[test]
    fn mixed_media_protects_the_newest_of_each_kind_and_respects_cancellation() {
        let media = |kind: &str, data: &str| json!({"type":kind,"source":{"type":"base64","data":data.repeat(128)}});
        let body = json!({"messages":[{"role":"user","content":[{"type":"tool_result","content":[
            media("audio", "a"), media("image", "b"), media("audio", "c"), media("image", "d")
        ]}]}]});
        let bytes = serialize_model_request(&body).len();
        let mut budget = MediaBudget::new(bytes - 1, &crate::harness::baseline());
        let cancel = CancellationToken::new();
        let mut wire = body.clone();
        let encoded = budget.fit(&mut wire, bytes, &cancel).unwrap();
        assert!(encoded.contains("Audio omitted"));
        assert!(budget.reduce(&mut wire, &cancel));
        assert!(!budget.reduce(&mut wire, &cancel));
        let blocks = &wire["messages"][0]["content"][0]["content"];
        assert_eq!(blocks[2], media("audio", "c"));
        assert_eq!(blocks[3], media("image", "d"));
        cancel.cancel();
        let mut wire = body.clone();
        assert!(!budget.reduce(&mut wire, &cancel));
        assert!(budget.fit(&mut wire, bytes, &cancel).is_none());
        assert_eq!(wire, body);
    }

    #[test]
    fn one_batch_is_halved_before_the_last_resort() {
        let mut budget = MediaBudget::new(4096, &crate::harness::baseline());
        let cancel = CancellationToken::new();
        let image = json!({"type":"image","source":{"type":"base64","data":"a".repeat(128)}});
        let mut body = json!({"messages":[{"role":"user","content":vec![image; 16]}]});
        for retained in [8, 4, 1] {
            assert!(budget.reduce(&mut body, &cancel));
            assert_eq!(body["messages"][0]["content"].as_array().unwrap().iter().filter(|block| block["type"] == "image").count(), retained);
        }
        assert!(!budget.reduce(&mut body, &cancel));
    }
}
