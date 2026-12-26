use crate::harness::{ResolvedHarness, TextId};
use serde_json::{json, Value};

const MAX_IMAGE_BYTES: usize = 5 * 1024 * 1024;
const MAX_AUDIO_BYTES: usize = 6 * 1024 * 1024;

#[derive(Default)]
pub(super) struct MediaBudget {
    images: usize,
    clips: usize,
    audio_bytes: usize,
}

impl MediaBudget {
    pub fn admit(
        &mut self,
        audio: bool,
        mime: &str,
        length: Option<usize>,
        units: impl Iterator<Item = u16>,
    ) -> Result<TextId, TextId> {
        if audio {
            let length = length.ok_or(TextId::ToolsMcpAudioInvalid)?;
            if !matches!(mime, "audio/wav" | "audio/mpeg") {
                return Err(TextId::ToolsMcpAudioInvalid);
            }
            if self.clips >= 16 || length > MAX_AUDIO_BYTES / 3 * 4 {
                return Err(TextId::ToolsMcpAudioLimit);
            }
            let bytes = decoded_bytes(length, units).ok_or(TextId::ToolsMcpAudioInvalid)?;
            if bytes > MAX_AUDIO_BYTES - self.audio_bytes {
                return Err(TextId::ToolsMcpAudioLimit);
            }
            self.clips += 1;
            self.audio_bytes += bytes;
            Ok(TextId::ToolsMcpAudio)
        } else {
            let length = length.ok_or(TextId::ToolsMcpImageMissingData)?;
            if !matches!(mime, "image/png" | "image/jpeg" | "image/gif" | "image/webp") {
                return Err(TextId::ToolsMcpImageInvalidMime);
            }
            if length > MAX_IMAGE_BYTES.div_ceil(3) * 4 {
                return Err(TextId::ToolsMcpImageLimit);
            }
            if self.images >= 5 {
                return Err(TextId::ToolsMcpImageCount);
            }
            if decoded_bytes(length, units).ok_or(TextId::ToolsMcpImageInvalidBase64)? > MAX_IMAGE_BYTES {
                return Err(TextId::ToolsMcpImageLimit);
            }
            self.images += 1;
            Ok(TextId::ToolsMcpImage)
        }
    }
}

pub(super) const MAX_ENCODED: usize = MAX_AUDIO_BYTES / 3 * 4;

fn decoded_bytes(length: usize, units: impl Iterator<Item = u16>) -> Option<usize> {
    if length == 0 || length % 4 != 0 { return None; }
    let mut padding = 0;
    for unit in units {
        if unit == b'=' as u16 {
            padding += 1;
            if padding > 2 { return None; }
        } else if padding != 0 || unit > 127
            || !((unit as u8).is_ascii_alphanumeric() || unit == b'+' as u16 || unit == b'/' as u16)
        {
            return None;
        }
    }
    Some(length / 4 * 3 - padding)
}

pub(super) fn feedback(
    admitted: Result<TextId, TextId>,
    mime: &str,
    encoded_mime: impl FnOnce() -> String,
    harness: &ResolvedHarness,
) -> String {
    let id = admitted.unwrap_or_else(|id| {
        tracing::warn!(reason = ?id, "MCP media omitted");
        id
    });
    match id {
        TextId::ToolsMcpImageMissingData | TextId::ToolsMcpImageInvalidMime => {
            harness.render(id, &[("mime", &encoded_mime())])
        }
        TextId::ToolsMcpImageCount | TextId::ToolsMcpAudioLimit | TextId::ToolsMcpAudioInvalid => harness.text(id).into(),
        _ => harness.render(id, &[("mime", mime)]),
    }
}

pub(super) fn format(result: &Value, harness: &ResolvedHarness) -> Value {
    let mut text = Vec::new();
    let mut media = Vec::new();
    let mut budget = MediaBudget::default();
    for block in result["content"].as_array().into_iter().flatten() {
        match block["type"].as_str() {
            Some("text") if block["text"].is_string() => text.push(block["text"].as_str().unwrap().to_owned()),
            Some(kind @ ("image" | "audio")) => {
                let mime = &block["mimeType"];
                let name = mime.as_str().unwrap_or("");
                let data = block["data"].as_str();
                let admitted = budget.admit(kind == "audio", name, data.map(str::len), data.unwrap_or("").bytes().map(u16::from));
                if admitted.is_ok() {
                    media.push((text.len(), json!({"type":kind,"source":{"type":"base64","media_type":name,"data":data}})));
                }
                text.push(feedback(admitted, name, || {
                    if crate::js::is_undefined(mime) || !matches!(mime, Value::Number(_) | Value::String(_) | Value::Bool(_)) || name.len() > 128 {
                        "null".into()
                    } else { crate::js::stringify(mime) }
                }, harness));
            }
            _ if block.get("data").is_some() || block["resource"].get("blob").is_some() || block["source"].get("data").is_some() => {
                tracing::warn!("MCP unsupported binary block omitted");
                text.push(harness.text(TextId::ToolsMcpBinaryUnsupported).into());
            }
            _ => text.push(crate::js::stringify(block)),
        }
    }
    let mut output = json!({"content":text.join("\n"),"isError":result["isError"].as_bool().unwrap_or(false)});
    if !media.is_empty() {
        let mut media = media.into_iter().peekable();
        let mut blocks = Vec::new();
        for (index, part) in text.into_iter().enumerate() {
            if let Some((_, block)) = media.next_if(|(position, _)| *position == index) {
                blocks.push(block);
            } else if !part.is_empty() {
                blocks.push(json!({"type":"text","text":part}));
            }
        }
        output["contentBlocks"] = Value::Array(blocks);
    }
    output
}
