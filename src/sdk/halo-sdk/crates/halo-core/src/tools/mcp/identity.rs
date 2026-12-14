use crate::js::text::JsText;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};

const MAX_NAME: usize = 64;

pub(super) fn normalize(name: &JsText) -> String {
    name.units()
        .map(|unit| match u8::try_from(unit) {
            Ok(byte) if byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-') => byte as char,
            _ => '_',
        })
        .collect()
}

fn digest(name: &JsText) -> String {
    let mut hash = Sha256::new();
    hash_text(&mut hash, name);
    hex::encode(&hash.finalize()[..8])
}

fn hash_text(hash: &mut Sha256, text: &JsText) {
    for unit in text.units() {
        hash.update(unit.to_le_bytes());
    }
}

fn qualified_digest(server: &JsText, original: &JsText) -> String {
    let mut hash = Sha256::new();
    hash.update((server.len() as u64).to_le_bytes());
    hash_text(&mut hash, server);
    hash_text(&mut hash, original);
    hex::encode(&hash.finalize()[..12])
}

fn suffix(attempt: usize) -> String {
    if attempt == 0 { String::new() } else { format!("_{attempt}") }
}

fn collision_alias(prefix: &str, base: &str, digest: &str, attempt: usize) -> String {
    let tag = format!("{digest}{}", suffix(attempt));
    if prefix.len() + base.len() + 2 + tag.len() <= MAX_NAME {
        format!("{prefix}{base}_h{tag}")
    } else {
        format!("{prefix}_H{tag}")
    }
}

fn compact_alias(prefix: &str, base: &str, digest: &str, attempt: usize) -> String {
    let tag = format!("_T{digest}{}", suffix(attempt));
    let service = &prefix["mcp__".len()..prefix.len() - 2];
    let budget = MAX_NAME - "mcp____".len() - tag.len();
    let service = &service[..service.len().min(budget / 2)];
    let base = &base[..base.len().min(budget - service.len())];
    format!("mcp__{service}__{base}{tag}")
}

pub fn matches_deny<'a>(
    current: &str,
    server: &JsText,
    original: &JsText,
    denied: impl Iterator<Item = &'a str>,
) -> bool {
    let mut denied = denied.filter(|name| name.starts_with("mcp__")).peekable();
    if denied.peek().is_none() {
        return false;
    }
    let prefix = format!("mcp__{}__", normalize(server));
    let base = normalize(original);
    let legacy = format!("{prefix}{base}");
    let mut legacy_digest = None;
    let mut compact_digest = None;
    for rule in denied {
        if rule == current || rule == legacy {
            return true;
        }
        let Some((stem, tag)) = rule.rsplit_once(['h', 'H', 'T']) else { continue };
        let marker = rule.as_bytes()[stem.len()];
        if !stem.ends_with('_') { continue; }
        let (hash, attempt) = match tag.split_once('_') {
            None => (tag, 0),
            Some((hash, count)) => match count.parse::<usize>() {
                Ok(count) if count > 0 => (hash, count),
                _ => continue,
            },
        };
        if hash.len() != if marker == b'T' { 24 } else { 16 }
            || !hash.bytes().all(|byte| byte.is_ascii_hexdigit())
        {
            continue;
        }
        if marker == b'T' {
            let digest = compact_digest.get_or_insert_with(|| qualified_digest(server, original));
            if rule == compact_alias(&prefix, &base, digest, attempt) { return true; }
        } else if rule.starts_with(&prefix) {
            let digest = legacy_digest.get_or_insert_with(|| digest(&original));
            if rule == collision_alias(&prefix, &base, digest, attempt) { return true; }
        }
    }
    false
}

/// The former public name of a collision alias, for conservative deny matching only.
pub fn legacy_collision_name(public: &str, original: &str) -> Option<String> {
    legacy_name(public, || original.into())
}

/// Lossless JavaScript counterpart for original tool names containing lone surrogate units.
pub fn legacy_collision_text(public: &str, original: &JsText) -> Option<String> {
    legacy_name(public, || original.clone())
}

fn legacy_name(public: &str, original: impl FnOnce() -> JsText) -> Option<String> {
    let marker = public.rfind(['h', 'H'])?;
    let (stem, tail) = public.split_at(marker);
    let stem = stem.strip_suffix('_')?;
    if !stem.starts_with("mcp__") {
        return None;
    }
    let tag = match tail[1..].split_once('_') {
        Some((tag, count)) if count.parse::<usize>().is_ok_and(|value| value > 0) => tag,
        Some(_) => return None,
        None => &tail[1..],
    };
    if tag.len() != 16 || !tag.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    let original = original();
    if digest(&original) != tag {
        return None;
    }
    let base = normalize(&original);
    let prefix = if tail.starts_with('H') {
        stem
    } else {
        stem.strip_suffix(&base)?
    };
    if !prefix.ends_with("__") {
        return None;
    }
    Some(format!("{prefix}{base}"))
}

pub(super) struct ToolIdentity {
    pub index: usize,
    pub original: JsText,
    pub name: String,
}

pub(super) fn tool_names(
    server: &JsText,
    tools: impl Iterator<Item = (usize, JsText)>,
) -> Vec<ToolIdentity> {
    let prefix = format!("mcp__{}__", normalize(server));
    let mut seen = HashSet::new();
    let mut needs_alias = false;
    let listed: Vec<_> = tools
        .map(|(index, original)| {
            let name = format!("{prefix}{}", normalize(&original));
            if !seen.insert(name.clone()) || name.len() > MAX_NAME {
                needs_alias = true;
            }
            ToolIdentity { index, original, name }
        })
        .collect();
    if !needs_alias {
        return listed;
    }
    // A literal alias-shaped name has priority over synthetic names.
    let mut reserved = seen;
    let mut groups = BTreeMap::<String, Vec<ToolIdentity>>::new();
    for tool in listed {
        groups.entry(tool.name.clone()).or_default().push(tool);
    }
    let mut result = Vec::new();
    for (name, mut group) in groups {
        let collision = group.len() > 1;
        if !collision && name.len() <= MAX_NAME {
            result.append(&mut group);
            continue;
        }
        let base = &name[prefix.len()..];
        group.sort_unstable_by(|a, b| a.original.cmp(&b.original));
        for entries in group.chunk_by_mut(|a, b| a.original == b.original) {
            if entries.len() > 1 {
                tracing::warn!(server = %server.quote_json(), tool = %entries[0].original.quote_json(), count = entries.len(), "Omitting only the MCP definitions that share an identical wire name");
                continue;
            }
            let tool = &mut entries[0];
            let hash = collision.then(|| digest(&tool.original));
            let mut compact_hash = None;
            for attempt in 0usize.. {
                let alias = hash.as_ref().map(|hash| collision_alias(&prefix, base, hash, attempt));
                let alias = alias.filter(|alias| alias.len() <= MAX_NAME).unwrap_or_else(|| {
                    let hash = compact_hash.get_or_insert_with(|| qualified_digest(server, &tool.original));
                    compact_alias(&prefix, base, hash, attempt)
                });
                if reserved.insert(alias.clone()) {
                    result.push(ToolIdentity { index: tool.index, original: tool.original.clone(), name: alias });
                    break;
                }
            }
        }
    }
    result.sort_unstable_by_key(|tool| tool.index);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(tools: &[JsText]) -> Vec<String> {
        tool_names(&"service".into(), tools.iter().cloned().enumerate())
            .into_iter()
            .map(|tool| tool.name)
            .collect()
    }

    #[test]
    fn deny_alias_uses_original_server_prefix_even_when_tool_exceeds_name_budget() {
        for base in ["look__up".into(), "x".repeat(60)] {
            let original = format!("{base}/");
            let other = format!("{base}*");
            let server: JsText = "srv__1".into();
            let tools = tool_names(
                &server,
                [original.as_str(), &other]
                    .into_iter()
                    .map(JsText::from)
                    .enumerate(),
            );
            let legacy = format!("mcp__srv__1__{base}_");
            for tool in tools {
                assert!(tool.name.len() <= 64);
                assert_eq!(
                    legacy_collision_name(&tool.name, tool.original.as_utf8().unwrap()),
                    Some(legacy.clone())
                );
                assert_eq!(legacy_collision_name(&tool.name, "different"), None);
            }
        }
    }

    #[test]
    fn allocation_reserves_literal_names_and_preserves_utf16_identity() {
        let first = JsText::from_utf16(vec![0xd800]);
        let second = JsText::from_utf16(vec![0xd801]);
        let pair = names(&[first.clone(), second.clone()]);
        assert_ne!(pair[0], pair[1]);
        assert_eq!(
            legacy_collision_text(&pair[0], &first).as_deref(),
            Some("mcp__service___")
        );
        assert_eq!(legacy_collision_text(&pair[0], &second), None);
        let literal: JsText = pair[0].strip_prefix("mcp__service__").unwrap().into();
        let forward = names(&[first.clone(), second.clone(), literal.clone()]);
        assert_eq!(forward[2], pair[0]);
        assert_ne!(forward[0], pair[0]);
        assert_eq!(forward[1], pair[1]);
        assert_eq!(
            names(&[literal, second, first]),
            forward.into_iter().rev().collect::<Vec<_>>()
        );
    }
}
