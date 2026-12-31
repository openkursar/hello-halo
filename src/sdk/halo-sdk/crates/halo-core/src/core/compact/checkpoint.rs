use super::{check_cancel, recovery::RecoveryPlan, CompactResult, DefaultCallbacks, MessageOrigin};
use crate::{
    core::{
        input_profile::{self, CheckpointOrigins, Recovery},
        loop_owner::{LoopExecution, LoopOwner},
        token_budget::TokenBudget,
        tokens::estimate_message_tokens,
        tool_context,
    },
    error::Result,
    harness::{ResolvedHarness, TextId},
    images::{inline_blocks, inline_omission},
};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    sync::{Arc, Mutex},
};
use tokio_util::sync::CancellationToken;

pub(super) fn boundary(session: &str, trigger: &str, pre_tokens: f64, summary: &str) -> Value {
    json!({"type":"system","subtype":"compact_boundary","summary":summary,
        "compact_metadata":{"trigger":trigger,"pre_tokens":pre_tokens},
        "session_id":session,"uuid":uuid::Uuid::new_v4().to_string()})
}

// Inherited messages are also the source for a local rebuild. Apply omissions
// only if the whole record can fit without that rebuild.
fn fit_images(
    messages: &mut [Value],
    mut excess: usize,
    harness: &ResolvedHarness,
    cancel: &CancellationToken,
) -> Result<Option<usize>> {
    let mut images = inline_blocks(messages);
    let Some((_, first)) = images.first() else {
        return Ok(None);
    };
    let notice = harness.text(TextId::ContextImagesCompacted);
    if crate::core::tokens::estimate_tokens(notice)
        >= crate::core::tokens::estimate_content_block_tokens(first)
    {
        return Ok(None);
    }
    let mut seen = HashSet::new();
    let mut duplicates = Vec::new();
    let mut unique = Vec::new();
    for (index, (_, block)) in images.iter().enumerate().rev() {
        check_cancel(cancel)?;
        if seen.insert(block["source"]["data"].as_str().unwrap()) {
            unique.push(index);
        } else {
            duplicates.push(index);
        }
    }
    drop(seen);
    let mut replacements = Vec::new();
    for index in duplicates.into_iter().rev().chain(unique.into_iter().rev()) {
        check_cancel(cancel)?;
        let Some((saved, replacement)) = inline_omission(images[index].1, notice) else {
            continue;
        };
        replacements.push((index, replacement));
        excess = excess.saturating_sub(saved);
        if excess == 0 {
            let omitted = replacements.len();
            for (index, replacement) in replacements {
                *images[index].1 = replacement;
            }
            return Ok(Some(omitted));
        }
    }
    Ok(None)
}

async fn save(
    owner: &dyn LoopOwner,
    messages: &mut [Value],
    summary: &str,
    harness: &ResolvedHarness,
    cancel: &CancellationToken,
    session_id: &str,
    origins: impl Fn() -> Option<Value>,
) -> Result<Option<f64>> {
    check_cancel(cancel)?;
    let Err(error) = owner.compact_observed(messages, summary, origins()).await else {
        return Ok(None);
    };
    let Some(excess) = owner.checkpoint_excess(&error) else {
        return Err(error);
    };
    check_cancel(cancel)?;
    let before = estimate_message_tokens(messages);
    let Some(omitted) = fit_images(messages, excess, harness, cancel)? else {
        return Err(error);
    };
    check_cancel(cancel)?;
    // Image omissions replace blocks in place, preserving text and result positions.
    owner.compact_observed(messages, summary, origins()).await?;
    tracing::warn!(
        session_id,
        excess,
        omitted,
        "Reduced inline images to fit the session checkpoint"
    );
    Ok(Some(before))
}

async fn save_reduced(
    session: &LoopExecution,
    result: &mut CompactResult,
    plan: &RecoveryPlan<'_>,
    recovery: Option<Recovery>,
) -> Result<Option<f64>> {
    let candidate = session.profile.active().map(|owner| {
        let mut next = owner.lock().unwrap().compacted(&result.origins, recovery);
        // Dialogue recovery can remove media and shift host text ranges.
        next.retain(|&index, _| match result.origins.get(index) {
            Some(Some(MessageOrigin::History { index: old })) => {
                plan.history[*old]["content"].as_array().map(Vec::len)
                    == result.messages[index]["content"].as_array().map(Vec::len)
            }
            _ => true,
        });
        (owner, next)
    });
    let length = result.messages.len();
    let before = save(
        session.owner.as_ref(),
        &mut result.messages,
        &result.summary,
        plan.harness,
        plan.cancel,
        plan.session_id,
        || candidate.as_ref().and_then(|(_, next)| input_profile::checkpoint(next, length)),
    )
    .await?;
    if let Some((owner, next)) = candidate {
        owner.lock().unwrap().install(next);
    }
    Ok(before)
}

pub(super) async fn commit(
    session: &LoopExecution,
    result: &mut CompactResult,
    plan: &RecoveryPlan<'_>,
    recovery_layout: &Mutex<Option<Recovery>>,
) -> Result<()> {
    let layout = || recovery_layout.lock().unwrap().take();
    match save_reduced(session, result, plan, layout()).await {
        Ok(None) => return Ok(()),
        Ok(Some(_)) => {}
        Err(error) if session.owner.checkpoint_excess(&error).is_some() => {
            *result = plan.for_checkpoint(Some(&result.summary)).await?;
            save_reduced(session, result, plan, layout()).await?;
        }
        Err(error) => return Err(error),
    }
    result.tokens_freed =
        estimate_message_tokens(plan.history) - estimate_message_tokens(&result.messages);
    Ok(())
}

pub(in crate::core) async fn inherit(
    session: &LoopExecution,
    messages: &mut Vec<Value>,
    budget: &TokenBudget,
    harness: &ResolvedHarness,
    discovery: &Option<Arc<Mutex<tool_context::State>>>,
    from_journal: bool,
) -> Result<Option<Value>> {
    let summary = "History retained at the selected session boundary.";
    let owner = session.owner.as_ref();
    let length = messages.len();
    let origins = || session.profile.checkpoint(length);
    // A retirement transfer may be the only copy of the original history.
    if !from_journal {
        owner.compact_observed(messages, summary, origins()).await?;
        return Ok(None);
    }
    let cancel = &session.lifetime;
    let id = &session.session_id;
    let pre_tokens = match save(owner, messages, summary, harness, cancel, id, origins).await {
        Ok(None) => return Ok(None),
        Ok(Some(before)) => before,
        Err(error) if owner.checkpoint_excess(&error).is_some() => {
            let observe = session.profile.enabled();
            let mut indices = Vec::new();
            let mut attachments = Vec::new();
            for (index, message) in messages.iter().enumerate() {
                if message["isMeta"] == true && message["toolContext"]["baselineAttachment"] != true {
                    if observe {
                        indices.push(index);
                    }
                    // A retained summary can carry an old baseline. Install only the current one.
                    let mut attachment = message.clone();
                    attachment.as_object_mut().unwrap().shift_remove("toolContext");
                    attachments.push(attachment);
                }
            }
            if let Some(state) = discovery {
                attachments.push(state.lock().unwrap().recovery_message());
            }
            let plan = RecoveryPlan {
                history: messages,
                attachments: &attachments,
                turn_start: messages.len().saturating_sub(1),
                required: true,
                minimal: false,
                capacity: budget.available_input_tokens(),
                target: budget.target_input_tokens(),
                archive: None,
                harness,
                callbacks: &DefaultCallbacks,
                cancel,
                session_id: id,
            };
            let mut result = plan.for_checkpoint(None).await?;
            if observe {
                for origin in &mut result.origins {
                    if let Some(MessageOrigin::Attachment { index }) = origin {
                        *origin = indices.get(*index).map(|&index| MessageOrigin::History { index });
                    }
                }
            }
            let mut origins = CheckpointOrigins { messages: result.origins, recovery: None };
            if discovery.is_some() {
                result.messages = tool_context::checkpoint::prepare_with_origins(
                    &result.messages, messages, None, harness, &mut origins, observe,
                )?;
            }
            result.origins = origins.messages;
            save_reduced(session, &mut result, &plan, origins.recovery).await?;
            let before = estimate_message_tokens(messages);
            *messages = result.messages;
            return Ok(Some(boundary(id, "auto", before, &result.summary)));
        }
        Err(error) => return Err(error),
    };
    Ok(Some(boundary(id, "auto", pre_tokens, summary)))
}
