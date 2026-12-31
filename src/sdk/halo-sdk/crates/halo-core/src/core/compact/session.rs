use super::{
    check_cancel, compact_error_template, recovery::RecoveryPlan, summary::summarize_history, CompactCallbacks,
    CompactCandidate, CompactResult, SummaryProvider,
};
use crate::{
    bridge::EventSink,
    core::{
        hooks, image_input, loop_failure, loop_owner::LoopExecution, messages,
        token_budget::TokenBudget,
    },
    error::{Error, Result},
    harness::ResolvedHarness,
    llm::{
        provider::Provider,
        usage::{self, RequestUsage},
    },
};
use async_trait::async_trait;
use serde_json::{json, Value};
use std::{
    sync::{atomic::Ordering, Arc, Mutex},
    time::Instant,
};
use tokio_util::sync::CancellationToken;

#[derive(Default)]
pub struct ContextState {
    pub compacted_history_tokens: Option<f64>,
    pub deferred_history_tokens: Option<f64>,
}
impl ContextState {
    pub fn reset(&mut self) {
        *self = Self::default();
    }
}
#[derive(Default)]
pub struct OutputAllowance {
    pub limit: Option<f64>,
    pub corrected: bool,
}
impl OutputAllowance {
    pub fn correct(&mut self, request: &Value, error: &Error, session: &str) -> Option<f64> {
        if self.corrected {
            return None;
        }
        let maximum = request["maxTokens"].as_f64()?;
        let details = error.details.as_ref()?;
        let status = details
            .get("statusCode")
            .or(details.get("status"))
            .and_then(Value::as_u64)?;
        if ![400, 422].contains(&status)
            || maximum < 1.0
            || maximum.fract() != 0.0
            || maximum > 9_007_199_254_740_991.0
        {
            return None;
        }
        static PREFIX: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
        static RANGE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
        let message = PREFIX
            .get_or_init(|| {
                regex::Regex::new(
                    r"(?i)^(?:[a-z][a-z0-9 ._-]{0,80} )?API error \((?:400|422)\):\s*",
                )
                .unwrap()
            })
            .replace(crate::js::trim_js(&error.message), "");
        let message = message
            .strip_prefix("Upstream request failed:")
            .map(crate::js::trim_start_js)
            .unwrap_or(&message);
        let message = message
            .strip_prefix("[invalid_request_error]")
            .map(crate::js::trim_start_js)
            .unwrap_or(message);
        let ceiling = if message.starts_with("[1210]") {
            if details["requestRejected"] != true {
                return None;
            }
            static BRACKETED_RANGE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
            BRACKETED_RANGE
                .get_or_init(|| {
                    regex::Regex::new(
                        r"^\[1210\]\[max_tokens参数非法：限制数值范围\[1,([1-9][0-9]{0,15})\]\]\[[a-zA-Z0-9_-]{1,128}\]$",
                    )
                    .unwrap()
                })
                .captures(message)?
                .get(1)?
        } else {
            let captures = RANGE
                .get_or_init(|| {
                    regex::Regex::new(
                        r#"(?i)^(['"`]?)max_(?:tokens|completion_tokens|output_tokens)(['"`]?)\s+must\s+be\s+between\s+1\s+and\s+(\d+)(?:\s+\(request_id:\s*[a-z0-9_-]+\))?\.?\s*$"#,
                    )
                    .unwrap()
                })
                .captures(message)?;
            if captures.get(1)?.as_str() != captures.get(2)?.as_str() {
                return None;
            }
            captures.get(3)?
        };
        let ceiling = ceiling.as_str().parse::<f64>().ok()?;
        if ceiling < 1.0 || ceiling >= maximum || ceiling > 9_007_199_254_740_991.0 {
            return None;
        }
        if request["thinking"]["type"] == "enabled"
            && ceiling <= request["thinking"]["budgetTokens"].as_f64().unwrap_or(0.0)
        {
            tracing::warn!(session_id=session,model=%request["model"],limit=ceiling,"Output limit correction cannot preserve the effective thinking budget; request was not replayed");
            return None;
        }
        self.corrected = true;
        self.limit = Some(ceiling);
        tracing::warn!(session_id=session,model=%request["model"],requested_max_tokens=maximum,max_tokens=ceiling,"Provider rejected the output allowance; retrying once with its explicit limit");
        Some(ceiling)
    }
}
#[derive(Default)]
struct ManualReplay {
    images: image_input::ImageInputState,
    images_retried: bool,
    image_repairs_reported: bool,
    omit_unsigned_thinking: bool,
}

impl ManualReplay {
    fn prepare(
        &mut self,
        records: &mut [Value],
        model: &str,
        supports_images: bool,
        harness: &ResolvedHarness,
        session_id: &str,
    ) -> bool {
        let (empty, relabeled) = image_input::repair_recorded(records, harness);
        if empty + relabeled > 0 && !self.image_repairs_reported {
            self.image_repairs_reported = true;
            tracing::warn!(session_id, empty, relabeled, "Repaired recorded images for the manual summary without changing history");
        }
        let projected = self.images.project_for_request(model, supports_images, records, harness);
        empty + relabeled + projected + self.remove_unsigned_thinking(records, harness) > 0
    }

    fn remove_unsigned_thinking(&self, records: &mut [Value], harness: &ResolvedHarness) -> usize {
        if self.omit_unsigned_thinking {
            messages::strip_unsigned_thinking(records, harness)
        } else {
            0
        }
    }

    fn recover(
        &mut self,
        error: &Error,
        records: &[Value],
        model: &str,
        session_id: &str,
    ) -> Option<&'static str> {
        // An error emitted after the response starts is not a rejected request.
        if !error.details.as_ref().is_some_and(|details| details["requestRejected"] == true) {
            return None;
        }
        if !self.omit_unsigned_thinking && loop_failure::status(error) == Some(400.0) && loop_failure::invalid_thinking(error) {
            let unsigned = messages::count_unsigned_thinking(records);
            if unsigned > 0 {
                self.omit_unsigned_thinking = true;
                tracing::warn!(session_id, unsigned, "Provider rejected recorded reasoning; retrying the manual summary without unsigned thinking blocks");
                return Some("reasoning_strip");
            }
        }
        if !self.images_retried && self.images.rejected(model, error, records) {
            self.images_retried = true;
            tracing::warn!(session_id, model, "Provider rejected recorded images; retrying the manual summary with text notices while retaining original history");
            return Some("image_input");
        }
        None
    }
}

struct Summary<'a> {
    provider: &'a Provider,
    budget: Mutex<TokenBudget>,
    allowance: Arc<Mutex<OutputAllowance>>,
    session: &'a LoopExecution,
    harness: &'a ResolvedHarness,
    manual_replay: Option<&'a Mutex<ManualReplay>>,
    options: &'a Value,
    record_offset: Mutex<Option<usize>>,
    resumed_usage: Mutex<Option<Arc<RequestUsage>>>,
    last_usage: Mutex<Option<Arc<RequestUsage>>>,
}
impl Summary<'_> {
    fn output_for(&self, request: &Value, requested: f64) -> (f64, u64) {
        let limit = self.allowance.lock().unwrap().limit;
        let ceiling = requested.min(limit.unwrap_or(f64::INFINITY));
        let budget = self.budget.lock().unwrap();
        let input = budget.estimate_observed(request, |_, message| !super::context::is_context(message));
        let thinking = if request["thinking"]["type"] == "enabled" {
            request["thinking"]["budgetTokens"].as_f64().unwrap_or(0.0)
        } else {
            0.0
        };
        let minimum = thinking + 1024.0_f64.min((ceiling - thinking).max(1.0));
        let available = budget.request_max_tokens(input.budget, Some(ceiling));
        (if available >= minimum { available } else { ceiling }, input.text)
    }
}

#[async_trait]
impl SummaryProvider for Summary<'_> {
    fn record_offset(&self, offset: Option<usize>) { *self.record_offset.lock().unwrap() = offset; }
    async fn complete(&self, sent: &mut Value, cancel: &CancellationToken) -> Result<Value> {
        let requested = sent["maxTokens"].as_f64().unwrap_or(0.0);
        let mut measure_output = true;
        let mut input_estimate = 0;
        let mut attempt = 0u32;
        let request_usage = self.resumed_usage.lock().unwrap().take()
            .or_else(|| RequestUsage::new(self.options, "compaction", self.session));
        if request_usage.is_some() {
            *self.last_usage.lock().unwrap() = request_usage.clone();
        }
        loop {
            check_cancel(cancel)?;
            let mut request = sent.clone();
            let profile = self.session.profile.active();
            let offset = *self.record_offset.lock().unwrap();
            let mut removed = Vec::new();
            let mut records: Vec<_> = sent["messages"].as_array().into_iter().flatten().enumerate()
                .filter_map(|(index, message)| {
                    if super::context::is_context(message) {
                        if profile.is_some() && removed.len() <= 4096 { removed.push(index); }
                        None
                    } else { Some(message.clone()) }
                }).collect();
            let repaired = self.manual_replay.is_some_and(|replay| {
                replay.lock().unwrap().prepare(
                    &mut records, sent["model"].as_str().unwrap_or(""), self.provider.capabilities["imageInput"] != false,
                    self.harness, &self.session.session_id,
                )
            });
            let mut observation = None;
            if let (Some(owner), Some(_)) = (profile, &request_usage) {
                let mut state = owner.lock().unwrap();
                let (openai, prompt_tools) = self.provider.input_format(&request);
                let mut draft = Box::new(state.begin(openai, prompt_tools, true));
                draft.summary_length = records.len();
                let mut skipped = 0;
                let projected = crate::core::tool_context::history::project_observed(&records, |index, message| {
                    while removed.get(skipped) == Some(&(index + skipped)) { skipped += 1; }
                    let original = offset.filter(|_| index + 1 < records.len() && removed.len() <= 4096)
                        .map(|start| start + index + skipped);
                    state.message(&mut draft, index, message, original, &[]);
                });
                drop(state);
                observation = Some((owner, draft));
                request["messages"] = json!(projected);
            } else {
                request["messages"] = json!(crate::core::tool_context::history::project(&records));
            }
            if measure_output {
                let input = if repaired { &request } else { &*sent };
                let (maximum, text) = self.output_for(input, requested);
                sent["maxTokens"] = json!(maximum);
                input_estimate = text;
                measure_output = false;
            }
            if let Some(usage) = &request_usage { usage.prepare(observation, input_estimate); }
            request["maxTokens"] = sent["maxTokens"].clone();
            let replay = self.manual_replay.map(move |state| (state, records));
            match self
                .provider
                .complete_observed(request, cancel.clone(), request_usage.clone())
                .await
            {
                Ok(response) => return Ok(response),
                Err(error) => {
                    if cancel.is_cancelled() {
                        return Err(error);
                    }
                    let details = error.details.as_ref().unwrap_or(&Value::Null);
                    if details["requestRejected"] == true {
                        if let Some(limit) = self.allowance.lock().unwrap().correct(
                            sent,
                            &error,
                            &self.session.session_id,
                        ) {
                            self.budget
                                .lock()
                                .unwrap()
                                .configure_output(sent["thinking"].clone(), Some(limit));
                            sent["maxTokens"] = json!(limit);
                            if let Some(usage) = &request_usage { usage.retry("output_limit", "loop"); }
                            continue;
                        }
                    }
                    if let Some(reason) = replay.and_then(|(state, records)| {
                        state.lock().unwrap().recover(
                            &error, &records, sent["model"].as_str().unwrap_or(""), &self.session.session_id,
                        )
                    }) {
                        if let Some(usage) = &request_usage {
                            usage.retry(reason, "loop");
                        }
                        measure_output = true;
                        continue;
                    }
                    let status = details
                        .get("statusCode")
                        .or(details.get("status"))
                        .and_then(Value::as_u64);
                    let retryable = details["retryable"].as_bool().unwrap_or_else(|| {
                        status.is_some_and(|status| crate::retry::retryable_status(status as u16))
                    });
                    if !retryable || details["retriesExhausted"] == true || attempt >= 10 {
                        return Err(error);
                    }
                    let delay = crate::retry::delay_for_attempt(attempt);
                    attempt += 1;
                    tracing::warn!(attempt,status,reason=%error.message,"Summary request failed; retrying the same summary segment");
                    let mut retry = json!({"type":"system","subtype":"api_retry","attempt":attempt,"max_retries":10,"retry_delay_ms":delay,"error_status":status,"error":"unknown","error_message":error.message,"session_id":self.session.session_id,"uuid":uuid::Uuid::new_v4().to_string()});
                    if let Some(usage) = &request_usage {
                        usage.tag(&mut retry, Some("loop"));
                        usage.retry(usage::retry_reason(&error), "loop");
                    }
                    self.session.emit(retry).await?;
                    tokio::select! {_=cancel.cancelled()=>return Err(Error::cancelled()),_=tokio::time::sleep(std::time::Duration::from_secs_f64(delay/1000.0))=>{}}
                }
            }
        }
    }
}
struct Callbacks<'a> {
    session: &'a LoopExecution,
    options: &'a Value,
    model: &'a str,
    budget: TokenBudget,
    request: Value,
    injected: &'a [Value],
    history: &'a [Value],
    transient: &'a [usize],
    pending_tokens: f64,
    discovery: Option<Value>,
    recovery_layout: Mutex<Option<crate::core::input_profile::Recovery>>,
    harness: Arc<ResolvedHarness>,
    manual_replay: Option<&'a Mutex<ManualReplay>>,
}
#[async_trait]
impl CompactCallbacks for Callbacks<'_> {
    fn has_estimator(&self) -> bool {
        true
    }
    async fn estimate(&self, messages: &[Value]) -> Result<f64> {
        let mut request = self.request.clone();
        let combined: Vec<_> = self.injected.iter().chain(messages).cloned().collect();
        request["messages"] = json!(crate::core::tool_context::history::project(&combined));
        Ok(self.budget.estimate_request(&request))
    }
    async fn estimate_candidate(&self, candidate: &CompactCandidate) -> Result<f64> {
        let tokens = self.estimate(&candidate.messages).await?;
        // The source request already includes pending notices; the checkpoint never does.
        Ok(if candidate.reference.as_deref() == Some("history") {
            tokens
        } else {
            tokens + self.pending_tokens
        })
    }
    async fn prepare_candidate(&self, candidate: CompactCandidate) -> Result<CompactCandidate> {
        let mut candidate = super::context::reconcile(candidate, self.transient);
        if let Some(replay) = self.manual_replay {
            replay.lock().unwrap().remove_unsigned_thinking(&mut candidate.messages, &self.harness);
        }
        if self.discovery.is_some() {
            let mut origins = crate::core::input_profile::CheckpointOrigins {
                messages: candidate.origins,
                recovery: None,
            };
            let observe = self.session.profile.enabled();
            candidate.messages = crate::core::tool_context::checkpoint::prepare_with_origins(
                &candidate.messages, self.history, self.discovery.as_ref(), &self.harness, &mut origins, observe,
            )?;
            candidate.origins = origins.messages;
            if observe {
                *self.recovery_layout.lock().unwrap() = origins.recovery;
            }
        }
        Ok(candidate)
    }
    async fn response(&self, response: &mut Value) -> Result<()> {
        self.session
            .charge_usage(
                &response["usage"],
                response["model"]
                    .as_str()
                    .filter(|model| !model.is_empty())
                    .unwrap_or(self.model),
            )
            .await?;
        let spent = self.session.budget_spent().await?;
        let maximum = crate::js::number(&self.options["maxBudgetUsd"]).unwrap_or(f64::INFINITY);
        if spent >= maximum {
            return Err(Error::template(
                "BUDGET_EXCEEDED",
                crate::harness::TextId::ContextExecutionBudget,
                &[
                    ("spent", crate::js::to_fixed(spent, 4).into()),
                    ("maximum", crate::js::to_fixed(maximum, 4).into()),
                ],
            ));
        }
        Ok(())
    }
}
pub enum CompactTrigger<'a> {
    Automatic {
        reactive: bool,
        turn_start: usize,
        minimal: bool,
        transient: &'a [usize],
        pending: &'a [Value],
    },
    Manual { instructions: Option<&'a str> },
}
impl CompactTrigger<'_> {
    fn name(&self) -> &'static str {
        match self { Self::Automatic { .. } => "auto", Self::Manual { .. } => "manual" }
    }
    fn instructions(&self) -> Option<&str> {
        match self { Self::Manual { instructions } => *instructions, _ => None }
    }
    fn reduce_target(&self) -> bool {
        matches!(self, Self::Manual { .. } | Self::Automatic { reactive: true, .. })
    }
}

pub(crate) async fn compact_request(
    session: &Arc<LoopExecution>,
    options: &Value,
    provider: &Provider,
    messages: &mut Vec<Value>,
    budget: &mut crate::core::loop_budget::LoopBudget<'_>,
    request: &Value,
    injected: &[Value],
    attachments: &[Value],
    discovery: Option<Value>,
    allowance: Arc<Mutex<OutputAllowance>>,
    cancel: &CancellationToken,
    trigger: CompactTrigger<'_>,
    retry_usage: &mut Option<Arc<RequestUsage>>,
) -> Result<CompactResult> {
    let harness = session
        .harness
        .for_model(request["model"].as_str().unwrap_or(""));
    let pre_tokens = budget.estimate_request(request);
    let window = budget.context_window();
    let output = budget.max_output_tokens();
    let mut summary_budget = TokenBudget::new(window, output);
    summary_budget.configure_output(request["thinking"].clone(), allowance.lock().unwrap().limit);
    let archive = session.owner.transcript_path(options, &session.session_id);
    let recovery_path = (!archive.is_empty() && options["persistSession"] != false && options["nativeQuery"] != true)
        .then_some(archive.as_str());
    let mut input = hooks::input(options, "PreCompact", &session.session_id);
    input["transcript_path"] = json!(archive);
    input["trigger"] = json!(trigger.name());
    input["custom_instructions"] = trigger.instructions().map(|value| json!(value)).unwrap_or(Value::Null);
    let hooked = hooks::run_protocol(
        options,
        "PreCompact",
        input,
        None,
        None,
        session.as_ref(),
        cancel,
        false,
        None,
        &harness,
    )
    .await;
    check_cancel(cancel)?;
    let mut attachments = attachments.to_vec();
    if let Some(text) = hooks::additional_context(&hooked, "PreCompact") {
        attachments.push(super::context::message(&text, &harness));
    }
    let started = Instant::now();
    let mut envelope = request.clone();
    if messages.iter().any(super::context::is_context) {
        let combined: Vec<_> = injected.iter().chain(messages.iter()).cloned().collect();
        let original = crate::core::messages::repair_with_harness(&combined, &harness).0;
        if let Some(projected) = envelope["messages"].as_array_mut().filter(|items| items.len() == original.len()) {
            for (message, source) in projected.iter_mut().zip(&original) {
                if super::context::is_context(source) { super::context::mark(message); }
            }
        }
    }
    let ceiling = output.min(allowance.lock().unwrap().limit.unwrap_or(f64::INFINITY));
    envelope["maxTokens"] = json!(ceiling);
    let target = if trigger.reduce_target() {
        budget.target_input_tokens().min((pre_tokens / 2.0).floor())
    } else {
        budget.target_input_tokens()
    };
    let capacity = budget.available_input_tokens();
    let compact_options = json!({"maxTokens":ceiling,"promptProfile":options["promptProfile"],"request":envelope,"injectedMessages":injected,"targetInputTokens":target,"maxInputTokens":capacity});
    let mut estimator = TokenBudget::new(window, output);
    estimator.configure_output(request["thinking"].clone(), allowance.lock().unwrap().limit);
    let manual_replay = matches!(trigger, CompactTrigger::Manual { .. })
        .then(|| Mutex::new(ManualReplay::default()));
    let summary_provider = Summary {
        provider,
        budget: Mutex::new(summary_budget),
        allowance,
        session,
        harness: &harness,
        manual_replay: manual_replay.as_ref(),
        options,
        record_offset: Mutex::new(Some(0)),
        resumed_usage: Mutex::new(retry_usage.take()),
        last_usage: Mutex::default(),
    };
    let (transient, pending) = match trigger {
        CompactTrigger::Automatic { transient, pending, .. } => (transient, pending),
        CompactTrigger::Manual { .. } => (&[][..], &[][..]),
    };
    let callbacks = Callbacks {
        transient,
        pending_tokens: pending.iter().map(crate::core::token_budget::estimate_input_message).sum(),
        session,
        options,
        model: request["model"].as_str().unwrap_or(""),
        budget: estimator,
        request: request.clone(),
        injected,
        history: messages,
        discovery,
        recovery_layout: Mutex::default(),
        harness: harness.clone(),
        manual_replay: manual_replay.as_ref(),
    };
    let automatic = match trigger {
        CompactTrigger::Manual { .. } => None,
        CompactTrigger::Automatic { reactive, turn_start, minimal, .. } => Some(RecoveryPlan {
            minimal,
            history: messages,
            attachments: &attachments,
            turn_start,
            required: reactive,
            capacity,
            target,
            archive: recovery_path,
            harness: &harness,
            callbacks: &callbacks,
            cancel,
            session_id: &session.session_id,
        }),
    };
    let result = if let Some(plan) = automatic.as_ref().filter(|plan| plan.minimal) {
        plan.minimal_request().await
    } else {
        let result = summarize_history(
            messages, &summary_provider, request["model"].as_str().unwrap_or(""),
            &attachments, trigger.instructions(), recovery_path, &compact_options,
            &callbacks, cancel, harness.clone(), automatic.as_ref(),
        ).await;
        match automatic {
            Some(plan) => {
                let has_summary = result.as_ref().is_ok_and(|result| result.tokens_freed > 0.0);
                let recovered = plan.finish(result).await;
                if !has_summary && recovered.is_ok() {
                    // A local rebuild did not use the rejected summary.
                    summary_provider.last_usage.lock().unwrap().take();
                }
                recovered
            }
            None => result,
        }
    };
    session
        .api_time_ms
        .fetch_add(started.elapsed().as_millis() as u64, Ordering::Relaxed);
    let last_usage = summary_provider.last_usage.into_inner().unwrap();
    let result = match result {
        Ok(result) => result,
        Err(error) => {
            *retry_usage = last_usage;
            return Err(error);
        }
    };
    if result.summary.is_empty() || result.tokens_freed <= 0.0 {
        return Err(compact_error_template(
            "no_progress",
            crate::harness::TextId::ContextCompactionUnsafeReduction,
            &[],
        ));
    }
    check_cancel(cancel)?;
    let candidate = session.profile.active().map(|owner| {
        let recovery = callbacks.recovery_layout.into_inner().unwrap();
        let mut next = owner.lock().unwrap().compacted(&result.origins, recovery);
        // Local dialogue recovery may remove media blocks and shift host text ranges.
        next.retain(|&index, _| match result.origins.get(index) {
            Some(Some(super::MessageOrigin::History { index: old })) => {
                messages[*old]["content"].as_array().map(Vec::len) == result.messages[index]["content"].as_array().map(Vec::len)
            }
            _ => true,
        });
        (owner, next)
    });
    let metadata = candidate.as_ref().and_then(|(_, next)| crate::core::input_profile::checkpoint(next, result.messages.len()));
    if let Err(error) = session
        .owner
        .compact_observed(&result.messages, &result.summary, metadata)
        .await
    {
        if cancel.is_cancelled() {
            return Err(error);
        }
        return Err(Error::template(
            "COMPACT_CHECKPOINT",
            crate::harness::TextId::ContextCompactionCheckpointFailed,
            &[("error", error.as_harness_message())],
        ));
    }
    if let Some((owner, next)) = candidate {
        owner.lock().unwrap().install(next);
    }
    *messages = result.messages.clone();
    session.owner.history_replaced(messages).await?;
    budget.reset();
    let post_tokens = budget.estimate_request(&json!({"messages":messages}));
    session
        .owner
        .context_state(request["model"].as_str().unwrap_or(""), Some(post_tokens), None)
        .await?;
    let mut input = hooks::input(options, "PostCompact", &session.session_id);
    input["transcript_path"] = json!(archive);
    input["trigger"] = json!(trigger.name());
    input["compact_summary"] = json!(result.summary);
    hooks::run_protocol(
        options,
        "PostCompact",
        input,
        None,
        None,
        session.as_ref(),
        cancel,
        false,
        None,
        &harness,
    )
    .await;
    tracing::info!(
        pre_tokens,
        tokens_freed = result.tokens_freed,
        "Context compacted"
    );
    let mut boundary = json!({"type":"system","subtype":"compact_boundary","summary":result.summary,"compact_metadata":{"trigger":trigger.name(),"pre_tokens":pre_tokens},"session_id":session.session_id,"uuid":uuid::Uuid::new_v4().to_string()});
    if let Some(usage) = last_usage {
        usage.tag(&mut boundary, None);
    }
    if options["usageEvents"] == true || session.profile.enabled() {
        boundary["compact_metadata"]["post_tokens"] = json!(post_tokens);
    }
    session.emit(boundary).await?;
    Ok(result)
}
