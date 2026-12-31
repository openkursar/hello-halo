use super::{
    check_cancel, compact_error_template, local, CompactCallbacks, CompactCandidate, CompactResult,
    MessageOrigin,
};
use crate::{
    core::tokens::estimate_message_tokens,
    error::Result,
    harness::{ResolvedHarness, TextId},
};
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

pub(super) struct RecoveryPlan<'a> {
    pub history: &'a [Value],
    pub attachments: &'a [Value],
    pub turn_start: usize,
    pub required: bool,
    pub minimal: bool,
    pub capacity: f64,
    pub target: f64,
    pub archive: Option<&'a str>,
    pub harness: &'a ResolvedHarness,
    pub callbacks: &'a dyn CompactCallbacks,
    pub cancel: &'a CancellationToken,
    pub session_id: &'a str,
}

fn user_input(message: &Value) -> bool {
    message["role"] == "user"
        && message["isMeta"] != true
        && (message["content"].is_string()
            || message["content"].as_array().is_some_and(|blocks| {
                blocks.iter().any(|block| {
                    matches!(block["type"].as_str(), Some("text" | "image" | "document"))
                })
            }))
}

// Do not carry tool metadata onto a message whose block positions have changed.
fn dialogue(message: &Value, current: bool) -> Option<Value> {
    if message["isMeta"] == true || (message["role"] != "assistant" && !user_input(message)) {
        return None;
    }
    let content = &message["content"];
    let content = if let Some(blocks) = content.as_array() {
        let retained: Vec<_> = blocks
            .iter()
            .filter(|block| {
                block["type"] == "text"
                    || (current
                        && message["role"] == "user"
                        && matches!(block["type"].as_str(), Some("image" | "document")))
            })
            .collect();
        if retained.is_empty() {
            return None;
        }
        json!(retained)
    } else {
        content.clone()
    };
    Some(json!({"role":message["role"],"content":content}))
}

impl RecoveryPlan<'_> {
    fn current_input_start(&self) -> Option<usize> {
        let boundary = self.turn_start.saturating_add(1).min(self.history.len());
        self.history[..boundary]
            .iter()
            .rposition(user_input)
            .or_else(|| self.history.iter().position(user_input))
    }

    pub fn inputs_before(&self, split: usize) -> Vec<usize> {
        let start = self.current_input_start().unwrap_or(split);
        (start..split)
            .filter(|&index| user_input(&self.history[index]))
            .collect()
    }

    pub async fn finish(&self, result: Result<CompactResult>) -> Result<CompactResult> {
        check_cancel(self.cancel)?;
        let reason = match &result {
            Ok(value) if value.tokens_freed > 0.0 => return result,
            Ok(_) => "no_progress",
            Err(error) if error.code == "COMPACT_ERROR" => error
                .details
                .as_ref()
                .and_then(|details| details["reason"].as_str())
                .unwrap_or_default(),
            Err(error) if super::is_context_exceeded(error) => "capacity",
            Err(_) => return result,
        };
        if !self.required
            || !matches!(
                reason,
                "empty" | "truncated" | "tool_use" | "capacity" | "no_progress"
            )
        {
            return result;
        }
        self.reduce(None, reason, false).await
    }

    pub async fn minimal_request(&self) -> Result<CompactResult> {
        self.reduce(None, "repeated_overflow", false).await
    }

    pub async fn with_summary(&self, summary: &str) -> Result<CompactResult> {
        self.reduce(Some(summary), "ineffective_summary", false).await
    }

    pub(super) async fn for_checkpoint(&self, summary: Option<&str>) -> Result<CompactResult> {
        self.reduce(summary, "checkpoint_size", summary.is_none()).await
    }

    fn notice(&self, summary: Option<&str>, start: usize) -> Value {
        let history = match summary {
            Some(text) => self.harness.render(
                TextId::ContextCompactionReducedHandover,
                &[("summary", text)],
            ),
            None => self
                .harness
                .text(TextId::ContextCompactionRecentOnly)
                .to_owned(),
        };
        let calls: Vec<_> = self.history[start..]
            .iter()
            .rev()
            .filter(|message| message["role"] == "assistant")
            .flat_map(|message| message["content"].as_array().into_iter().flatten().rev())
            .filter(|block| block["type"] == "tool_use")
            .filter_map(|block| block["name"].as_str())
            .take(8)
            .map(|name| name.chars().take(80).collect::<String>())
            .collect();
        let actions = if calls.is_empty() {
            String::new()
        } else {
            self.harness.render(
                TextId::ContextCompactionRecordedActions,
                &[("calls", &json!(calls).to_string())],
            )
        };
        let hint = local::recovery_hint(self.archive, self.harness);
        let text = self.harness.render(
            TextId::ContextCompactionOmittedWork,
            &[
                ("history", &history),
                ("actions", &actions),
                ("recovery", &hint),
            ],
        );
        json!({"role":"user","isMeta":true,"content":text})
    }

    async fn reduce(&self, summary: Option<&str>, reason: &str, keep_answer: bool) -> Result<CompactResult> {
        check_cancel(self.cancel)?;
        let start = self.current_input_start().ok_or_else(unavailable)?;
        let original = estimate_message_tokens(self.history);
        let mut source = CompactCandidate::history(self.history);
        source.reference = Some("history".into());
        let before = self.callbacks.estimate_candidate(&source).await?;
        drop(source);
        let limit = before.min(self.capacity);
        let mut base = CompactCandidate::created(vec![self.notice(summary, start)]);
        base.extend_attachments(self.attachments);
        let insert_at = base.messages.len();
        // Unlike a live turn, inherited history can end in a completed answer.
        for (offset, message) in self.history[start..].iter().enumerate() {
            if user_input(message) || (keep_answer && message["role"] == "assistant") {
                if let Some(input) = dialogue(message, true) {
                    base.push(
                        input,
                        Some(MessageOrigin::History {
                            index: start + offset,
                        }),
                    );
                }
            }
        }
        let mut required = self.callbacks.prepare_candidate(base.clone()).await?;
        let mut required_size = self.callbacks.estimate_candidate(&required).await?;
        if summary.is_none()
            && (required_size >= limit || estimate_message_tokens(&required.messages) >= original)
        {
            base.messages[0]["content"] =
                json!(self.harness.text(TextId::ContextCompactionMinimal));
            required = self.callbacks.prepare_candidate(base.clone()).await?;
            required_size = self.callbacks.estimate_candidate(&required).await?;
        }
        if required_size >= limit || estimate_message_tokens(&required.messages) >= original {
            if summary.is_none() {
                tracing::warn!(session_id=%self.session_id, before, required_size, limit, "Required input cannot be reduced safely; retaining history");
            }
            return Err(unavailable());
        }
        // Always try to keep the previous exchange. The soft target can be smaller
        // than the fixed prompt, especially after a provider-side rejection.
        let mut remaining = limit - required_size;
        let extra = (limit - self.target).max(0.0);
        let mut recent = Vec::new();
        let mut complete = 0;
        let previous = if self.minimal {
            &[][..]
        } else {
            &self.history[..start]
        };
        for (index, message) in previous.iter().enumerate().rev() {
            if recent.len() + required.messages.len() >= crate::history::MAX_HISTORY_MESSAGES {
                break;
            }
            let Some(text) = dialogue(message, false) else {
                continue;
            };
            remaining -= crate::core::token_budget::estimate_input_message(&text);
            if remaining <= 0.0 || (complete > 0 && remaining < extra) {
                break;
            }
            recent.push((index, text));
            if user_input(message) {
                complete = recent.len();
                if summary.is_some() {
                    break;
                }
            }
        }
        let mut selected = required;
        if complete > 0 {
            for (index, text) in recent.into_iter().take(complete).rev() {
                base.push(text, Some(MessageOrigin::History { index }));
            }
            base.messages[insert_at..].rotate_right(complete);
            base.origins[insert_at..].rotate_right(complete);
            let prepared = self.callbacks.prepare_candidate(base).await?;
            if estimate_message_tokens(&prepared.messages) < original
                && self.callbacks.estimate_candidate(&prepared).await? < limit
            {
                selected = prepared;
            }
        }
        check_cancel(self.cancel)?;
        let tokens_freed = original - estimate_message_tokens(&selected.messages);
        tracing::warn!(session_id=%self.session_id, reason, retained_summary=summary.is_some(),
            before, tokens_freed, "Rebuilt working context without tool exchanges");
        Ok(CompactResult {
            messages: selected.messages,
            origins: selected.origins,
            array_reference: selected.reference,
            summary: summary
                .unwrap_or_else(|| self.harness.text(TextId::ContextCompactionRecentOnly))
                .to_owned(),
            tokens_freed,
        })
    }
}

fn unavailable() -> crate::error::Error {
    compact_error_template("no_progress", TextId::ContextCompactionUnsafeReduction, &[])
}
