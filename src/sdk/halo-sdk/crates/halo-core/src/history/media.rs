use super::assets;
use crate::error::{Error, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::path::Path;
use tokio_util::sync::CancellationToken;

const SOURCE: &str = "journal_asset";
const MAX_ASSET_BYTES: usize = 24 * 1024 * 1024;
const MAX_REPLAY_BYTES: usize = 64 * 1024 * 1024;

fn invalid() -> Error {
    Error::new("INVALID_MEDIA_RECORD", "Invalid media reference in session history.")
}

fn unsupported_version() -> Error {
    Error::new(super::UNSUPPORTED_MEDIA_VERSION, "This session uses a newer media format. Upgrade before continuing.")
}

// The writer puts the version first so it survives an incomplete or oversized line.
pub(super) fn check_version_prefix(line: &[u8]) -> Result<()> {
    let Some(value) = line.trim_ascii_start().strip_prefix(b"{")
        .and_then(|rest| rest.trim_ascii_start().strip_prefix(b"\"mediaVersion\""))
        .and_then(|rest| rest.trim_ascii_start().strip_prefix(b":"))
    else { return Ok(()); };
    if value.starts_with(b"1,") { return Ok(()); }
    let mut input = serde_json::Deserializer::from_slice(value);
    let version: Option<f64> = serde::Deserialize::deserialize(&mut input).ok();
    if version != Some(1.0) {
        return Err(unsupported_version());
    }
    Ok(())
}

pub(super) fn check_version(entry: &Value) -> Result<()> {
    if entry.get("mediaVersion").is_some_and(|version| version.as_f64() != Some(1.0)) {
        return Err(unsupported_version());
    }
    Ok(())
}

pub(super) fn validate_input(message: &Value) -> Result<bool> {
    let mut media = false;
    for block in message["content"].as_array().into_iter().flatten() {
        let parts = if block["type"] == "tool_result" {
            let Some(inner) = block["content"].as_array() else { continue; };
            inner.as_slice()
        } else {
            std::slice::from_ref(block)
        };
        for part in parts {
            if matches!(part["type"].as_str(), Some("image" | "audio")) {
                if part["source"]["type"] == SOURCE {
                    tracing::warn!("Refused private media reference in external input");
                    return Err(invalid());
                }
                media |= part["source"]["type"] == "base64";
            }
        }
    }
    Ok(media)
}

// Never interpret objects inside tool arguments as media references.
pub(super) fn blocks(messages: &mut [Value]) -> Vec<&mut Value> {
    let mut found = Vec::new();
    for message in messages {
        let Some(content) = message.get_mut("content").and_then(Value::as_array_mut) else { continue; };
        for block in content {
            let parts = if block["type"] == "tool_result" {
                let Some(inner) = block.get_mut("content").and_then(Value::as_array_mut) else { continue; };
                inner.as_mut_slice()
            } else {
                std::slice::from_mut(block)
            };
            for part in parts {
                if matches!(part["type"].as_str(), Some("image" | "audio")) { found.push(part); }
            }
        }
    }
    found
}

pub(super) async fn persist(path: &Path, entry: &mut Value) -> Result<bool> {
    persist_blocks(path, entry, false).await
}

// The branch owner has already verified and copied existing references to its own directory.
pub(super) async fn persist_inherited(path: &Path, entry: &mut Value) -> Result<bool> {
    persist_blocks(path, entry, true).await
}

async fn persist_blocks(path: &Path, entry: &mut Value, inherited: bool) -> Result<bool> {
    let mut stored = false;
    for block in blocks(messages(entry)) {
        let source = &block["source"];
        if source["type"] == SOURCE {
            if !inherited { return Err(invalid()); }
            reference(block)?;
            stored = true;
            continue;
        }
        if source["type"] != "base64" { continue; }
        let bytes = source["data"].as_str()
            .filter(|data| !data.is_empty() && data.len() <= MAX_ASSET_BYTES / 3 * 4)
            .and_then(|data| STANDARD.decode(data).ok());
        let Some(bytes) = bytes else {
            if inherited { return Err(inheritance_error()); }
            continue;
        };
        let digest = match assets::store(path, &bytes).await {
            Ok(digest) => digest,
            Err(error) => {
                if inherited { return Err(inheritance_error()); }
                tracing::warn!(kind=?error.kind(), "Media storage unavailable; keeping original content inline");
                continue;
            }
        };
        let source = block["source"].as_object_mut().unwrap();
        source.shift_remove("data");
        source.insert("type".into(), json!(SOURCE));
        source.insert("sha256".into(), json!(digest));
        source.insert("bytes".into(), json!(bytes.len()));
        stored = true;
    }
    Ok(stored)
}

fn inheritance_error() -> Error {
    Error::new("MEDIA_UNAVAILABLE", "Cannot save all inherited media in the new session.")
}

fn reference(block: &Value) -> Result<Option<(&str, usize)>> {
    let source = &block["source"];
    if source["type"] != SOURCE { return Ok(None); }
    let digest = source["sha256"].as_str().ok_or_else(invalid)?;
    let size = source["bytes"].as_f64().filter(|v| v.fract() == 0.0 && (1.0..=MAX_ASSET_BYTES as f64).contains(v)).ok_or_else(invalid)?;
    if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) || source.get("data").is_some() {
        return Err(invalid());
    }
    Ok(Some((digest, size as usize)))
}

pub(super) fn validate(entry: &mut Value) -> Result<()> {
    check_version(entry)?;
    let versioned = entry.get("mediaVersion").is_some();
    for block in blocks(messages(entry)) {
        if reference(block)?.is_some() && !versioned { return Err(invalid()); }
    }
    Ok(())
}

async fn hydrate(path: &Path, block: &mut Value) -> Result<()> {
    let Some((digest, size)) = reference(block)? else { return Ok(()); };
    let bytes = assets::load(path, digest, size).await.map_err(|error| {
        tracing::warn!(kind=?error.kind(), "Stored media unavailable or damaged");
        Error::new("MEDIA_UNAVAILABLE", "A stored media attachment is missing or damaged.")
    })?;
    let source = block["source"].as_object_mut().unwrap();
    source.shift_remove("sha256");
    source.shift_remove("bytes");
    source.insert("type".into(), json!("base64"));
    source.insert("data".into(), Value::String(STANDARD.encode(bytes)));
    Ok(())
}

#[derive(Clone, Copy)]
pub(super) enum PublicMedia {
    All,
    Omit,
    Block(usize),
}

// Size the entire selection before reading any files. Inline bytes already count in the JSONL line.
pub(super) fn select_public(entry: &mut Value, selection: PublicMedia) -> Result<(usize, usize)> {
    check_version(entry)?;
    let versioned = entry.get("mediaVersion").is_some();
    let mut count = 0;
    let mut extra = 0usize;
    for block in blocks(messages(entry)) {
        let source = &block["source"];
        if !matches!(source["type"].as_str(), Some(SOURCE | "base64")) { continue; }
        if source["type"] == SOURCE && !versioned { return Err(invalid()); }
        let selected = match selection {
            PublicMedia::All => true,
            PublicMedia::Omit => false,
            PublicMedia::Block(index) => index == count,
        };
        count += 1;
        if !selected {
            let mut omitted = json!({"type":"omitted"});
            if let Some(mime) = source["media_type"].as_str() {
                omitted["media_type"] = json!(mime);
            }
            block["source"] = omitted;
        } else if let Some((_, size)) = reference(block)? {
            extra = extra.saturating_add(size.div_ceil(3) * 4);
        }
    }
    if matches!(selection, PublicMedia::Block(index) if index >= count) {
        return Err(Error::new("HISTORY_MEDIA_RANGE", "mediaBlock is outside this message. Use mediaBlock: 'omit' to get mediaBlockCount.")
            .with_details(json!({"name":"RangeError","mediaBlockCount":count})));
    }
    Ok((count, extra))
}

pub(super) async fn restore_public(path: &Path, entry: &mut Value, cancel: &CancellationToken) -> Result<()> {
    for block in blocks(messages(entry)) {
        if cancel.is_cancelled() { return Err(Error::cancelled()); }
        hydrate(path, block).await?;
    }
    Ok(())
}

pub(super) async fn copy_record_media(src: &Path, dst: &Path, entry: &mut Value, cancel: &CancellationToken) -> Result<()> {
    validate(entry)?;
    for block in blocks(messages(entry)) {
        if cancel.is_cancelled() { return Err(Error::cancelled()); }
        if let Some((digest, size)) = reference(block)? {
            let bytes = assets::load(src, digest, size).await.map_err(|_| Error::new("MEDIA_UNAVAILABLE", "Cannot copy missing or damaged media."))?;
            if assets::store(dst, &bytes).await? != digest { return Err(invalid()); }
        }
    }
    Ok(())
}

fn unavailable(block: &mut Value, text: &str) {
    let mut notice = json!({"type":"text","text":text});
    if let Some(cache) = block.get("cache_control") { notice["cache_control"] = cache.clone(); }
    *block = notice;
}

// A persistent session need not carry more old media than its transport could send.
// Never discard the latest sample of either modality, even on an oversized input.
pub(super) fn bound_live(history: &mut [Value], limit: usize, audio: bool, harness: &crate::harness::ResolvedHarness) -> usize {
    use crate::harness::TextId;
    let mut media = blocks(history);
    let mut deferred = 0usize;
    let mut latest = [None, None];
    let mut total = 0usize;
    for (i, block) in media.iter().enumerate() {
        if block["source"]["type"] == "base64" {
            if let Some(data) = block["source"]["data"].as_str() {
                if !audio && block["type"] == "audio" {
                    deferred = deferred.saturating_add(data.len());
                } else {
                    total = total.saturating_add(data.len());
                }
                latest[usize::from(block["type"] == "audio")] = Some(i);
            }
        }
    }
    let mut omitted = 0;
    for (i, block) in media.iter_mut().enumerate() {
        if total <= limit { break; }
        if latest.contains(&Some(i)) || block["source"]["type"] != "base64" || (!audio && block["type"] == "audio") { continue; }
        let Some(data) = block["source"]["data"].as_str() else { continue; };
        total -= data.len();
        let notice = if block["type"] == "audio" { TextId::ProvidersHttpAudioOmitted } else { TextId::ProvidersHttpImageOmitted };
        unavailable(block, harness.text(notice));
        omitted += 1;
    }
    // Recordings unavailable on this route occupy replay memory, not wire capacity.
    if deferred > MAX_REPLAY_BYTES.saturating_sub(total) {
        for (i, block) in media.iter_mut().enumerate() {
            if deferred <= MAX_REPLAY_BYTES.saturating_sub(total) { break; }
            if latest[1] == Some(i) || block["type"] != "audio" || block["source"]["type"] != "base64" { continue; }
            let Some(data) = block["source"]["data"].as_str() else { continue; };
            deferred -= data.len();
            unavailable(block, OMITTED);
            omitted += 1;
        }
    }
    omitted
}

const OMITTED: &str = "[Earlier media omitted from active memory. The original is stored in session history.]";

// Keep the bytes out of the message tree while reading legacy inline journals.
// A separate queue per modality protects the latest image and audio even when interleaved.
#[derive(Default)]
pub(super) struct InlineWindow {
    samples: [std::collections::VecDeque<(usize, Value)>; 2],
    next: usize,
    bytes: usize,
}

impl InlineWindow {
    pub(super) fn retain(&mut self, message: &mut Value, hydrate: bool) {
        for block in blocks(std::slice::from_mut(message)) {
            if block["source"]["type"] != "base64" { continue; }
            let index = self.next;
            self.next += 1;
            let Some(size) = block["source"]["data"].as_str().map(str::len) else { continue; };
            let data = block["source"]["data"].take();
            if !hydrate { continue; }
            let kind = usize::from(block["type"] == "audio");
            self.samples[kind].push_back((index, data));
            self.bytes += size;
            while self.bytes > MAX_REPLAY_BYTES {
                let Some(queue) = self.samples.iter_mut().filter(|q| q.len() > 1).min_by_key(|q| q[0].0) else { break; };
                self.bytes -= queue.pop_front().unwrap().1.as_str().unwrap().len();
            }
        }
    }

    pub(super) fn restore<'a>(mut self, messages: impl DoubleEndedIterator<Item = &'a mut Value>) {
        if self.next == 0 { return; }
        let mut omitted = 0;
        for block in messages.rev().flat_map(|message| blocks(std::slice::from_mut(message)).into_iter().rev()) {
            if block["source"]["type"] != "base64" { continue; }
            self.next -= 1;
            if block["source"].get("data") != Some(&Value::Null) { continue; }
            let queue = &mut self.samples[usize::from(block["type"] == "audio")];
            if queue.back().is_some_and(|(index, _)| *index == self.next) {
                block["source"]["data"] = queue.pop_back().unwrap().1;
            } else {
                unavailable(block, OMITTED);
                omitted += 1;
            }
        }
        if omitted > 0 { tracing::warn!(omitted, "Earlier inline media retained on disk outside active replay budget"); }
    }
}

// Resolve only the surviving checkpoint and tail, newest first. The journal remains intact.
pub(super) async fn replay(path: &Path, history: &mut [Value]) -> Result<()> {
    let mut remaining = MAX_REPLAY_BYTES;
    let mut omitted = 0;
    let mut media = blocks(history);
    let mut latest = [None, None];
    for (i, block) in media.iter().enumerate() {
        if matches!(block["source"]["type"].as_str(), Some(SOURCE | "base64")) {
            latest[usize::from(block["type"] == "audio")] = Some(i);
        }
    }
    // Reserve both latest samples before filling the remaining window in reverse order.
    latest.sort_unstable();
    let mut protected = Vec::new();
    for i in latest.into_iter().rev().flatten() { protected.push(media.remove(i)); }
    for block in protected.into_iter().chain(media.into_iter().rev()) {
        if let Some((_, size)) = reference(block)? {
            let bytes = size.div_ceil(3) * 4;
            if bytes > remaining {
                unavailable(block, OMITTED);
                omitted += 1;
            } else if hydrate(path, block).await.is_err() {
                unavailable(block, "[Stored media unavailable. Do not infer its contents.]");
            } else {
                remaining -= bytes;
            }
        } else if block["source"]["type"] == "base64" {
            let bytes = block["source"]["data"].as_str().map_or(0, str::len);
            if bytes > remaining {
                unavailable(block, OMITTED);
                omitted += 1;
            } else {
                remaining -= bytes;
            }
        }
    }
    if omitted > 0 { tracing::warn!(omitted, "Earlier media retained on disk outside active replay budget"); }
    Ok(())
}

fn messages(entry: &mut Value) -> &mut [Value] {
    if entry["type"] == "compact_checkpoint" {
        entry.get_mut("messages").and_then(Value::as_array_mut).map(Vec::as_mut_slice).unwrap_or_default()
    } else {
        entry.get_mut("message").map(std::slice::from_mut).unwrap_or_default()
    }
}
