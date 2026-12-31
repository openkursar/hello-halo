use super::anthropic_request::{build_body, build_headers};
use super::{transport::AttemptClient, usage::{self as usage_events, Attempt, RequestUsage, UsageSchema}};
use crate::{
    bridge::HostBridge,
    error::{Error, Result},
    js::{stringify, truthy},
};
use serde_json::{json, Value};
use std::{collections::VecDeque, sync::Arc, time::Duration};
use tokio_util::sync::CancellationToken;

#[derive(Clone)]
pub struct AnthropicProvider {
    config: Value,
    bridge: Arc<dyn HostBridge>,
    http: AttemptClient,
}

pub fn resolve_model(request:&Value,config:&Value)->Result<String>{
    request["model"].as_str().filter(|value|!value.is_empty()).or(config["defaultModel"].as_str()).filter(|value|!value.is_empty()).map(str::to_owned)
        .ok_or_else(||Error::new("MISSING_MODEL","No model specified: set ProviderRequest.model or AnthropicProviderConfig.defaultModel."))
}

impl AnthropicProvider {
    pub fn new(config: Value, bridge: Arc<dyn HostBridge>, client: reqwest::Client) -> Self {
        Self::with_http(config, bridge, AttemptClient::supplied(client))
    }
    pub fn with_http(config: Value, bridge: Arc<dyn HostBridge>, http: AttemptClient) -> Self {
        Self {
            config,
            bridge,
            http,
        }
    }
    pub fn resolve_model(&self, request: &Value) -> Result<String> {
        resolve_model(request,&self.config)
    }
    pub async fn list_models(&self, cancellation: &CancellationToken) -> Result<Value> {
        if !truthy(&self.config["apiKey"]) {
            return Ok(json!([]));
        }
        let outcome = async {
            let mut headers = build_headers(&self.config, &json!({}), false, 0, self.bridge.as_ref(), cancellation).await?;
            headers.as_object_mut().unwrap().remove("content-type");
            let client = self.http.client(cancellation).await?;
            let mut request = client.get(format!("{}/v1/models?limit=100", self.config["baseUrl"].as_str().unwrap_or("https://api.anthropic.com").trim_end_matches('/')));
            for (key, value) in headers.as_object().into_iter().flatten() { if let Some(value)=value.as_str().filter(|_| !usage_events::reserved_header(key)) { request=request.header(key,value); } }
            let response = tokio::select! { _=cancellation.cancelled()=>return Err(Error::cancelled()), response=request.send()=>response.map_err(|error|Error::new("PROVIDER_ERROR",error.without_url().to_string()))? };
            if !response.status().is_success() { tracing::warn!(status=response.status().as_u16(), "Provider model list request failed"); return Ok(json!([])); }
            let value:Value=tokio::select! { _=cancellation.cancelled()=>return Err(Error::cancelled()), value=response.json()=>value.map_err(|error|Error::new("PROVIDER_ERROR",error.without_url().to_string()))? };
            Ok(json!(value["data"].as_array().into_iter().flatten().filter(|model|model["id"].is_string()).map(|model|json!({"id":model["id"],"providerId":"anthropic","name":model.get("display_name").filter(|value|!value.is_null()).unwrap_or(&model["id"]),"contextWindow":200000,"maxOutputTokens":16384})).collect::<Vec<_>>()))
        }.await;
        match outcome {
            Ok(value) => Ok(value),
            Err(error) if cancellation.is_cancelled() => Err(error),
            Err(error) => {
                tracing::warn!(
                    code = error.code,
                    message = error.message,
                    "Provider model list unavailable"
                );
                Ok(json!([]))
            }
        }
    }
    pub fn health_check(&self) -> Value {
        if truthy(&self.config["apiKey"]) {
            json!({"status":"healthy"})
        } else {
            json!({"status":"unavailable","reason":"No API key configured"})
        }
    }

    pub async fn stream(
        &self,
        request: Value,
        cancellation: CancellationToken,
    ) -> Result<AnthropicStream> {
        self.stream_with_harness(request, cancellation, &crate::harness::baseline(), None).await
    }

    pub(super) async fn stream_with_harness(
        &self,
        request: Value,
        cancellation: CancellationToken,
        harness: &crate::harness::ResolvedHarness,
        usage: Option<Arc<RequestUsage>>,
    ) -> Result<AnthropicStream> {
        let mut body =
            build_body(&request, &self.config, self.bridge.as_ref(), &cancellation).await?;
        if let Some(usage) = &usage {
            if crate::js::truthy(&self.config["requestIdentity"]["systemPrefix"]) {
                if let Some(prefix) = body["system"][0]["text"].as_str() { usage.observe(|draft| draft.extra("system", prefix)); }
            }
        }
        body["stream"] = json!(true);
        Ok(AnthropicStream {
            provider: self.clone(),
            request,
            cancellation,
            response: None,
            decoder: Default::default(),
            events: VecDeque::new(),
            done: false,
            attempt: 0,
            consecutive_overloads: 0,
            streaming_failures: 0,
            response_started: false,
            refused: false,
            delay_ms: None,
            image_budget: self.config["anthropicMaxRequestBytes"].as_u64()
                .map(|bytes| super::anthropic_payload::ImageBudget::new(bytes as usize, harness)),
            body,
            usage,
            receipt: None,
        })
    }
}

pub struct AnthropicStream {
    provider: AnthropicProvider,
    request: Value,
    cancellation: CancellationToken,
    response: Option<reqwest::Response>,
    decoder: super::sse::Decoder,
    events: VecDeque<Value>,
    done: bool,
    attempt: u32,
    consecutive_overloads: u32,
    streaming_failures: u32,
    response_started: bool,
    refused: bool,
    delay_ms: Option<f64>,
    image_budget: Option<super::anthropic_payload::ImageBudget>,
    body: Value,
    usage: Option<Arc<RequestUsage>>,
    pub(super) receipt: Option<Attempt>,
}

impl AnthropicStream {
    pub async fn next(&mut self) -> Result<Option<Value>> {
        let result = self.next_event().await;
        if self.receipt.is_some() && (self.done || result.is_err()) {
            Attempt::stream_ended(&mut self.receipt, result.as_ref().map(|_| ()));
        }
        result
    }

    async fn next_event(&mut self) -> Result<Option<Value>> {
        if self.done {
            return Ok(None);
        }
        if self.cancellation.is_cancelled() {
            return Err(Error::cancelled());
        }
        loop {
            if let Some(event) = self.events.pop_front() {
                if event["type"] == "message_stop" {
                    self.done = true;
                }
                return Ok(Some(event));
            }
            if let Some(delay) = self.delay_ms.take() {
                tokio::select! {
                    _ = self.cancellation.cancelled() => return Err(Error::cancelled()),
                    _ = tokio::time::sleep(Duration::from_secs_f64(delay / 1000.0)) => {}
                }
            }
            if self.response.is_none() {
                if let Err(error) = self.open().await {
                    self.retry_observed(error).await?;
                    continue;
                }
                if !self.events.is_empty() {
                    continue;
                }
            }
            let result = self.read_event().await;
            match result {
                Ok(Some(raw)) => {
                    if let Some(receipt) = &mut self.receipt { receipt.anthropic(&raw); }
                    if let Some(event) = map_event(&raw) {
                        match event["type"].as_str() {
                            Some("error") => {
                                self.retry_observed(stream_error(&event)).await?;
                                continue;
                            }
                            Some("message_delta") if event["stopReason"] == "refusal" => self.refused = true,
                            Some("message_stop") => {
                                self.done = true;
                                self.response.take();
                            }
                            _ => {}
                        }
                        self.response_started = true;
                        return Ok(Some(event));
                    }
                }
                Ok(None) => {
                    self.streaming_failures += 1;
                    self.retry_observed(provider_template(
                        crate::harness::TextId::ProvidersStreamMissingAnthropicEnd,
                        &[], None, true, false,
                    )).await?;
                }
                Err(error) => {
                    if self.cancellation.is_cancelled() {
                        return Err(Error::cancelled());
                    }
                    self.streaming_failures += 1;
                    self.retry_observed(error).await?;
                }
            }
        }
    }

    async fn open(&mut self) -> Result<()> {
        let config = &self.provider.config;
        let url = format!(
            "{}/v1/messages{}",
            config["baseUrl"]
                .as_str()
                .unwrap_or("https://api.anthropic.com")
                .trim_end_matches('/'),
            if truthy(&config["requestIdentity"]["betaQueryParam"]) {
                "?beta=true"
            } else {
                ""
            }
        );
        let headers = build_headers(
            config,
            &self.request["providerOptions"],
            self.request["thinking"]["type"] == "enabled",
            self.attempt,
            self.provider.bridge.as_ref(),
            &self.cancellation,
        )
        .await?;
        let streaming = self.streaming_failures < 1;
        self.body["stream"] = json!(streaming);
        let encode = || {
            let encoded = super::transport::serialize_model_request(&self.body);
            let bytes = encoded.len();
            let Some(budget) = self.image_budget.as_mut().filter(|budget| bytes > budget.limit) else {
                return Ok(encoded);
            };
            drop(encoded);
            budget.fit(&mut self.body, bytes, &self.cancellation).ok_or_else(|| {
                if self.cancellation.is_cancelled() { return Error::cancelled(); }
                tracing::warn!(bytes, limit = budget.limit, "Anthropic request cannot fit configured byte limit; not sent");
                provider_template(
                    crate::harness::TextId::ProvidersHttpPayloadTooLarge,
                    &[("bytes", budget.limit.to_string().into())], Some(413), false, true,
                )
            })
        };
        let (client, mut request, correlates) = self.provider.http
            .model_request(&url, &headers, encode, self.usage.as_deref(), &self.cancellation).await?;
        self.receipt = self.usage.as_ref().map(|usage| {
            if let Some((notice, count)) = self.image_budget.as_mut().and_then(|budget| budget.take_notices()) {
                usage.observe(|draft| draft.image_notices(notice, count));
            }
            usage.start("anthropic", &self.body, UsageSchema::Anthropic, correlates.then_some(&mut request), &self.cancellation)
        });
        let response = tokio::select! {
            biased;
            _ = self.cancellation.cancelled() => return Err(Error::cancelled()),
            response = client.execute(request) => response.map_err(|error| provider_error(&error.without_url().to_string(), None, true, false))?,
        };
        if let Some(receipt) = &mut self.receipt { receipt.http_response(&response); }
        let status = response.status().as_u16();
        if !(200..300).contains(&status) {
            let mut delay = retry_delay(response.headers(), status, self.attempt);
            let allow_reduction = status == 413 && !self.response_started && self.image_budget.is_some()
                && !response.headers().get("x-should-retry").is_some_and(|hint| hint == "false");
            let body = tokio::select! {
                _ = self.cancellation.cancelled() => return Err(Error::cancelled()),
                body = response.text() => body.unwrap_or_else(|error| { tracing::warn!(status, error=%error.without_url(), "HTTP error body unavailable"); String::new() }),
            };
            let reason = api_error_message(&body, self.receipt.as_mut());
            let mut error = if let Some(reason) = &reason {
                provider_template(
                    crate::harness::TextId::ProvidersHttpError,
                    &[
                        ("provider", "Anthropic".into()),
                        ("status", status.to_string().into()),
                        ("reason", reason.clone().into()),
                    ],
                    Some(status),
                    delay.is_some(),
                    !self.response_started,
                )
            } else {
                provider_template(
                    crate::harness::TextId::ProvidersHttpErrorWithoutBody,
                    &[
                        ("provider", "Anthropic".into()),
                        ("status", status.to_string().into()),
                    ],
                    Some(status),
                    delay.is_some(),
                    !self.response_started,
                )
            };
            if !self.response_started && super::context_rejection(status, &body) {
                error.details.as_mut().unwrap()["contextExceeded"] = json!(true);
            }
            if allow_reduction && error.details.as_ref().unwrap()["contextExceeded"] != true
                && !super::context_rejection_message(&error.message)
            {
                let reduced = self.attempt < crate::retry::MAX_RETRIES && self.image_budget.as_mut()
                    .is_some_and(|budget| budget.reduce(&mut self.body, &self.cancellation));
                if self.cancellation.is_cancelled() { return Err(Error::cancelled()); }
                error.details.as_mut().unwrap()["retryable"] = json!(reduced);
                delay = reduced.then_some(delay.unwrap_or(0.0));
                if !reduced {
                    tracing::warn!(attempt = self.attempt, "Anthropic HTTP 413; no further image reduction available");
                }
            }
            let message = error.message.clone();
            error.details.as_mut().unwrap()["retryDelayMs"] = json!(delay);
            error.details.as_mut().unwrap()["retryReason"] =
                json!(reason.unwrap_or_else(|| message.clone()));
            return Err(error);
        }
        if streaming {
            self.response = Some(response);
        } else {
            self.response_started = true;
            let complete: Value = tokio::select! {
                _ = self.cancellation.cancelled() => return Err(Error::cancelled()),
                response = response.json() => response.map_err(|error| provider_error(&error.without_url().to_string(), None, true, false))?,
            };
            if let Some(receipt) = &mut self.receipt { receipt.complete_response(&complete); }
            if truthy(&complete["error"]) {
                return Err(stream_error(
                    &json!({"errorType":complete["error"]["type"],"message":complete["error"]["message"]}),
                ));
            }
            if !truthy(&complete["stop_reason"]) || !complete["content"].is_array() {
                return Err(provider_template(
                    crate::harness::TextId::ProvidersStreamIncompleteResponse,
                    &[],
                    None,
                    true,
                    false,
                ));
            }
            let mut request = self.request.clone();
            request["model"] = json!(self.provider.resolve_model(&request)?);
            self.events
                .extend(non_streaming_events(&complete, &request));
        }
        Ok(())
    }

    async fn retry_observed(&mut self, error: Error) -> Result<()> {
        if self.usage.is_none() || self.refused { return self.retry(error, None); }
        let reason = if self.streaming_failures == 1 && self.body["stream"] == true && self.response.is_some() {
            "non_streaming_fallback"
        } else if self.image_budget.is_some() && error.details.as_ref().is_some_and(|details| details["statusCode"] == 413) {
            "image_input"
        } else if self.response.is_some() && error.details.as_ref().is_none_or(|details| details["statusCode"].is_null()) {
            "stream_incomplete"
        } else {
            usage_events::retry_reason(&error)
        };
        let result = self.retry(error.clone(), None);
        if result.is_ok() {
            if let Some(receipt) = self.receipt.take() { receipt.failed(&error); }
            self.usage.as_ref().unwrap().retry(reason, "transport");
        }
        result
    }

    fn retry(&mut self, mut error: Error, delay: Option<f64>) -> Result<()> {
        if self.cancellation.is_cancelled() {
            return Err(Error::cancelled());
        }
        if self.refused {
            tracing::warn!(model = self.request["model"].as_str(), "Anthropic stream ended after a refusal; completing without retry");
            self.response.take();
            self.events.push_back(json!({"type":"message_stop"}));
            return Ok(());
        }
        let details = error.details.as_ref().cloned().unwrap_or(Value::Null);
        if details["retryable"] != true {
            return Err(error);
        }
        let status = details["statusCode"].as_u64();
        if status == Some(529) {
            if self.request["providerOptions"]["querySource"] == "background" {
                error.details.as_mut().unwrap()["retriesExhausted"] = json!(true);
                return Err(error);
            }
            if self.consecutive_overloads >= 3
                && self.request["providerOptions"]["fallbackModelAvailable"] == true
            {
                let mut fallback = provider_template(
                    crate::harness::TextId::ProvidersHttpOverloaded,
                    &[("retries", self.consecutive_overloads.to_string().into())],
                    Some(529),
                    true,
                    false,
                );
                fallback.details.as_mut().unwrap()["name"] = json!("ModelFallbackError");
                fallback.details.as_mut().unwrap()["retriesExhausted"] = json!(true);
                return Err(fallback);
            }
            self.consecutive_overloads += 1;
        } else {
            self.consecutive_overloads = 0;
        }
        if self.attempt >= 10 {
            error.details.as_mut().unwrap()["retriesExhausted"] = json!(true);
            return Err(error);
        }
        let delay = delay
            .or(details["retryDelayMs"].as_f64())
            .unwrap_or_else(|| backoff(self.attempt));
        self.attempt += 1;
        self.response.take();
        self.decoder = Default::default();
        self.delay_ms = Some(delay);
        tracing::warn!(
            attempt = self.attempt,
            status,
            delay_ms = delay,
            "Provider request failed; retrying"
        );
        self.events.push_back(json!({"type":"retry","attempt":self.attempt,"maxRetries":10,"delayMs":delay,"status":status,"message":details["retryReason"].as_str().unwrap_or(&error.message)}));
        Ok(())
    }

    async fn read_event(&mut self) -> Result<Option<Value>> {
        loop {
            match self.decoder.next().map_err(|id| provider_template(id, &[], None, true, false))? {
                Some(super::sse::Record::Data(value)) => return Ok(Some(value)),
                Some(super::sse::Record::Done) => return Ok(None),
                None if self.decoder.ended() => return Ok(None),
                None => {}
            }
            let response = self.response.as_mut().ok_or_else(|| {
                provider_template(
                    crate::harness::TextId::ProvidersStreamUnreadableBody,
                    &[],
                    None,
                    true,
                    false,
                )
            })?;
            let chunk = tokio::select! {
                _ = self.cancellation.cancelled() => return Err(Error::cancelled()),
                chunk = response.chunk() => chunk.map_err(|error| provider_error(&error.without_url().to_string(), None, true, false))?,
            };
            match chunk {
                Some(bytes) => self.decoder.push(&bytes).map_err(|id| provider_template(id, &[], None, true, false))?,
                None => self.decoder.finish(),
            }
        }
    }

    pub async fn close(&mut self) -> Result<()> {
        if let Some(receipt) = self.receipt.take() { receipt.failed(&Error::cancelled()); }
        self.response.take();
        self.decoder = Default::default();
        self.done = true;
        Ok(())
    }
}

fn provider_template(
    id: crate::harness::TextId,
    values: &[(&str, crate::harness::Message)],
    status: Option<u16>,
    retryable: bool,
    rejected: bool,
) -> Error {
    provider_error("", status, retryable, rejected).with_harness(id, values)
}
fn provider_error(message: &str, status: Option<u16>, retryable: bool, rejected: bool) -> Error {
    let mut details = json!({"name":"ProviderError","provider":"Anthropic","retryable":retryable,"requestRejected":rejected,"retriesExhausted":false});
    if let Some(status) = status {
        details["statusCode"] = json!(status);
    }
    Error::new("PROVIDER_ERROR", message).with_details(details)
}

fn stream_error(event: &Value) -> Error {
    let status = match event["errorType"].as_str().unwrap_or("") {
        "overloaded_error" => Some(529),
        "rate_limit_error" => Some(429),
        "api_error" | "server_error" => Some(500),
        "authentication_error" => Some(401),
        "permission_error" => Some(403),
        "invalid_request_error" => Some(400),
        "not_found_error" => Some(404),
        _ => None,
    };
    if let Some(message) = event["message"].as_str() {
        let mut error =
            provider_error(message, status, status.is_some_and(retryable_status), false);
        if let Some(message) = event
            .get("harness")
            .and_then(|value| serde_json::from_value::<crate::harness::Message>(value.clone()).ok())
            .filter(crate::harness::Message::is_valid)
        {
            error.harness = Some(message);
        }
        error
    } else {
        provider_template(
            crate::harness::TextId::ProvidersStreamUnknownApiError,
            &[],
            status,
            status.is_some_and(retryable_status),
            false,
        )
    }
}

fn retryable_status(status: u16) -> bool {
    crate::retry::retryable_status(status)
}
fn backoff(attempt: u32) -> f64 {
    crate::retry::delay_for_attempt(attempt)
}
fn retry_delay(headers: &reqwest::header::HeaderMap, status: u16, attempt: u32) -> Option<f64> {
    crate::retry::http_retry_delay(
        attempt,
        status,
        headers
            .get("x-should-retry")
            .and_then(|value| value.to_str().ok()),
        headers
            .get("retry-after")
            .and_then(|value| value.to_str().ok()),
        chrono::Utc::now().timestamp_millis(),
    )
}

fn api_error_message(body: &str, receipt: Option<&mut Attempt>) -> Option<String> {
    match serde_json::from_str::<Value>(body) {
        Ok(value) => super::http_error_message(&value, receipt),
        Err(_) => (!body.is_empty())
            .then(|| String::from_utf16_lossy(&body.encode_utf16().take(500).collect::<Vec<_>>())),
    }
}

pub fn map_event(raw: &Value) -> Option<Value> {
    let kind = raw["__event"]
        .as_str()
        .or(raw["type"].as_str())
        .unwrap_or("");
    let index = raw["index"].as_u64().unwrap_or(0);
    Some(match kind {
        "message_start" => {
            json!({"type":kind,"id":raw["message"]["id"].as_str().unwrap_or("unknown"),"model":raw["message"]["model"].as_str().unwrap_or(""),"usage":usage(&raw["message"]["usage"])})
        }
        "content_block_start" => {
            json!({"type":kind,"index":index,"content_block":map_block(&raw["content_block"])})
        }
        "content_block_delta" => {
            let delta = &raw["delta"];
            let (field, source) = match delta["type"].as_str()? {
                "text_delta" => ("text", "text"),
                "thinking_delta" => ("thinking", "thinking"),
                "input_json_delta" => ("partialJson", "partial_json"),
                "signature_delta" => ("signature", "signature"),
                _ => return None,
            };
            let mut event = json!({"type":delta["type"],"index":index});
            event[field] = json!(delta[source].as_str().unwrap_or(""));
            event
        }
        "content_block_stop" => json!({"type":kind,"index":index}),
        "message_delta" => {
            let mut event = json!({"type":kind});
            if truthy(&raw["delta"]["stop_reason"]) {
                event["stopReason"] = raw["delta"]["stop_reason"].clone();
            }
            // A refusal explains itself here; dropping the block leaves an empty
            // answer and a bare "refusal" the host cannot explain to anyone.
            if let Some(details) = raw["delta"].get("stop_details").filter(|value| value.is_object()) {
                event["stopDetails"] = details.clone();
            }
            if let Some(input) = raw.get("usage").filter(|v| truthy(v)) {
                let mut usage = serde_json::Map::new();
                for key in [
                    "input_tokens",
                    "output_tokens",
                    "cache_creation_input_tokens",
                    "cache_read_input_tokens",
                ] {
                    if input[key].is_number() {
                        usage.insert(key.into(), input[key].clone());
                    }
                }
                event["usage"] = Value::Object(usage);
            }
            event
        }
        "message_stop" => json!({"type":kind}),
        "error" => {
            let mut event = json!({"type":kind,"errorType":raw["error"]["type"].as_str().unwrap_or("unknown_error"),"message":raw["error"]["message"].as_str().unwrap_or(crate::harness::TextId::ProvidersStreamUnknownError.default_text())});
            if raw["error"]["message"].as_str().is_none() {
                event["harness"] = serde_json::to_value(crate::harness::Message::template(
                    crate::harness::TextId::ProvidersStreamUnknownError,
                    &[],
                ))
                .unwrap();
            }
            event
        }
        _ => return None,
    })
}

fn usage(raw: &Value) -> Value {
    let mut value = json!({"input_tokens":raw["input_tokens"].as_f64().unwrap_or(0.0),"output_tokens":raw["output_tokens"].as_f64().unwrap_or(0.0)});
    for key in ["cache_creation_input_tokens", "cache_read_input_tokens"] {
        if let Some(item) = raw.get(key) {
            value[key] = item.clone();
        }
    }
    value
}

fn map_block(raw: &Value) -> Value {
    match raw["type"].as_str().unwrap_or("") {
        "text" => json!({"type":"text","text":raw["text"].as_str().unwrap_or("")}),
        "thinking" => {
            let mut block =
                json!({"type":"thinking","thinking":raw["thinking"].as_str().unwrap_or("")});
            if truthy(&raw["signature"]) {
                block["signature"] = raw["signature"].clone();
            }
            block
        }
        "tool_use" => {
            json!({"type":"tool_use","id":raw["id"].as_str().unwrap_or(""),"name":raw["name"].as_str().unwrap_or(""),"input":raw.get("input").filter(|v| !v.is_null()).cloned().unwrap_or(json!({}))})
        }
        "signature" => {
            json!({"type":"signature","signature":raw["signature"].as_str().unwrap_or("")})
        }
        _ => json!({"type":"text","text":""}),
    }
}

fn non_streaming_events(response: &Value, request: &Value) -> Vec<Value> {
    let usage = usage(&response["usage"]);
    let stop = response["delta"]
        .get("stop_reason")
        .filter(|value| !value.is_null())
        .or_else(|| response.get("stop_reason").filter(|value| !value.is_null()))
        .cloned()
        .unwrap_or(Value::Null);
    let mut events = vec![
        json!({"type":"message_start","id":response["id"].as_str().unwrap_or("unknown"),"model":response.get("model").filter(|value| !value.is_null()).unwrap_or(&request["model"]),"usage":usage,"stopReason":stop}),
    ];
    for (index, block) in response["content"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
    {
        let kind = block["type"].as_str().unwrap_or("");
        let mut start = map_block(block);
        if kind == "text" {
            start["text"] = json!("");
        }
        if kind == "thinking" {
            start = json!({"type":"thinking","thinking":""});
        }
        if !["text", "thinking", "tool_use"].contains(&kind) {
            start = json!({"type":"text","text":""});
        }
        events.push(json!({"type":"content_block_start","index":index,"content_block":start}));
        match kind {
            "text" => {
                if truthy(&block["text"]) {
                    events.push(json!({"type":"text_delta","index":index,"text":block["text"]}));
                }
            }
            "thinking" => {
                for (field, event) in [
                    ("thinking", "thinking_delta"),
                    ("signature", "signature_delta"),
                ] {
                    if truthy(&block[field]) {
                        let mut value = json!({"type":event,"index":index});
                        value[field] = block[field].clone();
                        events.push(value);
                    }
                }
            }
            "tool_use" => {
                let input = crate::js::data::stringify(
                    block
                        .get("input")
                        .filter(|value| !value.is_null())
                        .unwrap_or(&json!({})),
                );
                if input != "{}" {
                    events
                        .push(json!({"type":"input_json_delta","index":index,"partialJson":input}));
                }
            }
            _ => events.push(json!({"type":"text_delta","index":index,"text":stringify(block)})),
        }
        events.push(json!({"type":"content_block_stop","index":index}));
    }
    let mut delta = json!({"type":"message_delta","stopReason":stop,"usage":usage});
    if let Some(details) = response["delta"]
        .get("stop_details")
        .filter(|value| value.is_object())
        .or_else(|| response.get("stop_details").filter(|value| value.is_object()))
    {
        delta["stopDetails"] = details.clone();
    }
    events.push(delta);
    events.push(json!({"type":"message_stop"}));
    events
}

#[cfg(test)]
mod tests {
    use super::*;
    struct NoCallbacks;

    #[async_trait::async_trait]
    impl HostBridge for NoCallbacks {
        async fn call(
            &self,
            _method: &str,
            _params: Value,
            _cancellation: &CancellationToken,
        ) -> Result<Value> {
            Err(Error::new("UNEXPECTED_CALLBACK", "Unexpected test callback"))
        }
    }

    async fn request_body(socket: &mut tokio::net::TcpStream) -> Value {
        use tokio::io::AsyncReadExt;
        let mut bytes = Vec::new();
        let mut buffer = [0u8; 4096];
        let header_end = loop {
            let read = socket.read(&mut buffer).await.unwrap();
            assert!(read > 0);
            bytes.extend_from_slice(&buffer[..read]);
            if let Some(end) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
                break end + 4;
            }
        };
        let headers = String::from_utf8_lossy(&bytes[..header_end]);
        let length: usize = headers
            .lines()
            .filter_map(|line| line.split_once(':'))
            .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
            .map(|(_, value)| value.trim().parse().unwrap())
            .unwrap();
        while bytes.len() < header_end + length {
            let read = socket.read(&mut buffer).await.unwrap();
            assert!(read > 0);
            bytes.extend_from_slice(&buffer[..read]);
        }
        serde_json::from_slice(&bytes[header_end..header_end + length]).unwrap()
    }

    fn image_request() -> Value {
        let image = |id: &str| json!({"type":"image","source":{"type":"base64","media_type":"image/png","data":id.repeat(128)}});
        json!({"model":"fixture", "messages":[
            {"role":"user","content":[image("a"),image("b"),{"type":"text","text":"look 🔍\n"}]},
            {"role":"assistant","content":[{"type":"tool_use","name":"Read","id":"x","input":{"sample":image("ignored")}}]},
            {"role":"user","content":[{"type":"tool_result","tool_use_id":"x","content":[image("c"),image("d")]}]}
        ]})
    }

    #[tokio::test]
    async fn image_budget_retries_only_smaller_bodies_and_preserves_the_latest_batch() {
        use tokio::io::AsyncWriteExt;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut requests = Vec::new();
            for _ in 0..4 {
                let (mut socket, _) = listener.accept().await.unwrap();
                requests.push(request_body(&mut socket).await);
                socket.write_all(b"HTTP/1.1 413 Too Large\r\nConnection: close\r\nContent-Length: 5\r\n\r\nlarge").await.unwrap();
            }
            requests
        });
        let provider = AnthropicProvider::new(
            json!({"apiKey":"fixture","baseUrl":format!("http://{address}"),"anthropicMaxRequestBytes":32768}),
            Arc::new(NoCallbacks), reqwest::Client::new(),
        );
        let mut stream = provider.stream(image_request(), CancellationToken::new()).await.unwrap();
        for attempt in 1..=3 {
            let event = stream.next().await.unwrap().unwrap();
            assert_eq!(event["type"], "retry");
            assert_eq!(event["status"], 413);
            assert_eq!(event["message"], "large");
            assert_eq!(event["attempt"], attempt);
        }
        let error = stream.next().await.unwrap_err();
        assert_eq!(error.details.unwrap()["statusCode"], 413);
        assert_eq!(stream.request, image_request());
        let requests = server.await.unwrap();
        for pair in requests.windows(2) {
            assert!(stringify(&pair[0]).len() > stringify(&pair[1]).len());
            assert_eq!(pair[0]["messages"][1], pair[1]["messages"][1]);
        }
        assert_eq!(requests[0]["messages"][2], requests[2]["messages"][2]);
        let result = &requests[3]["messages"][2]["content"][0];
        assert_eq!(result["tool_use_id"], "x");
        assert_eq!(result["content"][0]["text"], "[Image omitted to fit the request size limit.]");
        assert_eq!(result["content"][1]["source"]["data"], "d".repeat(128));
    }

    #[tokio::test]
    async fn image_recovery_respects_context_errors_headers_output_and_cancellation() {
        use tokio::io::AsyncWriteExt;
        for (reason, header, started, enabled, cancel) in [
            ("prompt is too long", "", false, true, false),
            (r#"{"error":{"code":"context_length_exceeded"}}"#, "", false, true, false),
            ("large", "x-should-retry: false\r\n", false, true, false),
            ("large", "", true, true, false),
            ("large", "", false, false, false),
            ("large", "", false, true, true),
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let server = tokio::spawn(async move {
                let (mut socket, _) = listener.accept().await.unwrap();
                let sent = request_body(&mut socket).await;
                socket.write_all(format!("HTTP/1.1 413 Too Large\r\n{header}Connection: close\r\nContent-Length: {}\r\n\r\n{reason}", reason.len()).as_bytes()).await.unwrap();
                sent
            });
            let provider = AnthropicProvider::new(
                json!({"apiKey":"fixture","baseUrl":format!("http://{address}"),"anthropicMaxRequestBytes":enabled.then_some(32768)}),
                Arc::new(NoCallbacks), reqwest::Client::new(),
            );
            let token = CancellationToken::new();
            let mut stream = provider.stream(image_request(), token.clone()).await.unwrap();
            stream.response_started = started;
            if cancel {
                assert_eq!(stream.next().await.unwrap().unwrap()["type"], "retry");
                token.cancel();
                assert_eq!(stream.next().await.unwrap_err().code, "ABORTED");
                server.await.unwrap();
            } else {
                assert_eq!(stream.next().await.unwrap_err().details.unwrap()["statusCode"], 413);
                assert_eq!(stream.attempt, 0);
                assert_eq!(server.await.unwrap()["messages"], stream.body["messages"]);
            }
        }
    }

    #[tokio::test]
    async fn nonstreaming_fallback_preserves_output_thinking_and_request_body() {
        use tokio::io::AsyncWriteExt;
        for failed_body in ["", "data: not-json\n\n"] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let server = tokio::spawn(async move {
                let mut requests = Vec::new();
                for attempt in 0..2 {
                    let (mut socket, _) = listener.accept().await.unwrap();
                    requests.push(request_body(&mut socket).await);
                    let (content_type, body) = if attempt == 0 {
                        ("text/event-stream", failed_body.to_owned())
                    } else {
                        ("application/json", stringify(&json!({
                            "id":"response", "model":"fixture", "stop_reason":"end_turn",
                            "content":[{"type":"text","text":"answer"}],
                            "usage":{"input_tokens":20,"output_tokens":4}
                        })))
                    };
                    socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
                }
                requests
            });
            let provider = AnthropicProvider::new(
                json!({"apiKey":"fixture", "baseUrl":format!("http://{address}")}),
                Arc::new(NoCallbacks),
                reqwest::Client::new(),
            );
            let mut stream = provider.stream(json!({
                "model":"fixture", "maxTokens":128000,
                "thinking":{"type":"enabled","budgetTokens":96000},
                "systemPrompt":"Keep this instruction",
                "messages":[{"role":"user","content":"hello"}],
                "tools":[{"name":"Read","description":"Read a file","input_schema":{"type":"object","properties":{"path":{"type":"string"}}}}],
                "providerOptions":{"effort":"high"}
            }), CancellationToken::new()).await.unwrap();
            let expected: Value = serde_json::from_str(
                &super::super::transport::serialize_model_request(&stream.body),
            ).unwrap();
            let events = tokio::time::timeout(Duration::from_secs(15), async {
                let mut events = Vec::new();
                while let Some(event) = stream.next().await.unwrap() {
                    events.push(event);
                }
                events
            }).await.unwrap();
            assert_eq!(events[0]["type"], "retry");
            assert_eq!(events[0]["attempt"], 1);
            assert_eq!(events.last().unwrap()["type"], "message_stop");
            assert!(events.iter().any(|event| event["text"] == "answer"));
            assert!(events.iter().any(|event| event["usage"]["output_tokens"] == 4.0));
            let requests = server.await.unwrap();
            assert_eq!(requests.len(), 2);
            assert_eq!(requests[0], expected);
            assert_eq!(requests[0]["stream"], true);
            assert_eq!(requests[1]["stream"], false);
            assert_eq!(requests[1]["max_tokens"].as_f64(), Some(128000.0));
            assert_eq!(requests[1]["thinking"]["budget_tokens"].as_f64(), Some(96000.0));
            let mut fallback = requests[1].clone();
            fallback["stream"] = json!(true);
            assert_eq!(requests[0], fallback);
        }
    }

    #[tokio::test]
    async fn cancelled_fallback_does_not_open_another_request() {
        let cancellation = CancellationToken::new();
        let provider = AnthropicProvider::new(
            json!({"apiKey":"fixture","baseUrl":"http://127.0.0.1:1"}),
            Arc::new(NoCallbacks),
            reqwest::Client::new(),
        );
        let mut stream = provider.stream(
            json!({"model":"fixture","messages":[],"maxTokens":128000}),
            cancellation.clone(),
        ).await.unwrap();
        stream.streaming_failures = 1;
        cancellation.cancel();
        assert_eq!(stream.next().await.unwrap_err().code, "ABORTED");
        assert_eq!(stream.attempt, 0);
        assert!(stream.response.is_none());
    }

    #[test]
    fn nonretryable_error_and_retry_limit_remain_terminal() {
        let provider = AnthropicProvider::new(
            json!({}), Arc::new(NoCallbacks), reqwest::Client::new(),
        );
        let mut stream = AnthropicStream {
            provider, request: json!({}), cancellation: CancellationToken::new(),
            response: None, decoder: Default::default(), events: VecDeque::new(),
            done: false, attempt: 0, consecutive_overloads: 0, streaming_failures: 1,
            response_started: false, refused: false, delay_ms: None, image_budget: None, body: json!({}),
            usage: None, receipt: None,
        };
        let error = stream.retry(provider_error("invalid", Some(400), false, true), None).unwrap_err();
        assert_eq!(error.details.unwrap()["statusCode"], 400);
        assert_eq!(stream.attempt, 0);
        assert!(stream.events.is_empty());
        stream.attempt = 10;
        let error = stream.retry(provider_error("unavailable", Some(500), true, false), None).unwrap_err();
        assert_eq!(error.details.unwrap()["retriesExhausted"], true);
        assert_eq!(stream.attempt, 10);
        assert!(stream.events.is_empty());
    }

    fn retry_stream(request: Value) -> AnthropicStream {
        AnthropicStream {
            provider: AnthropicProvider::new(json!({}), Arc::new(NoCallbacks), reqwest::Client::new()),
            request, cancellation: CancellationToken::new(), response: None,
            decoder: Default::default(), events: VecDeque::new(), done: false,
            attempt: 0, consecutive_overloads: 0, streaming_failures: 0,
            response_started: false, refused: false, delay_ms: None, image_budget: None, body: json!({}),
            usage: None, receipt: None,
        }
    }

    #[test]
    fn retry_budget_preserves_positive_hint_delay_and_every_inband_attempt() {
        for status in [400, 503] {
            let mut stream = retry_stream(json!({}));
            for attempt in 1..=10 {
                stream.retry(provider_error("busy", Some(status), true, false), Some(7000.)).unwrap();
                assert_eq!(stream.events.pop_front().unwrap(), json!({
                    "type":"retry", "attempt":attempt, "maxRetries":10,
                    "delayMs":7000., "status":status, "message":"busy"
                }));
                assert_eq!(stream.delay_ms, Some(7000.));
            }
            let failure = stream.retry(provider_error("down", Some(status), true, false), None).unwrap_err();
            let details = failure.details.unwrap();
            assert_eq!(details["statusCode"], status);
            assert_eq!(details["retryable"], true);
            assert_eq!(details["retriesExhausted"], true);
            assert_eq!(stream.attempt, 10);
            assert!(stream.events.is_empty());
        }
    }

    #[test]
    fn overloads_share_budget_reset_on_other_failures_and_respect_background() {
        let overloaded = || provider_error("Overloaded", Some(529), true, false);
        let mut fallback = retry_stream(json!({"providerOptions":{"fallbackModelAvailable":true}}));
        for attempt in 1..=3 {
            fallback.retry(overloaded(), Some(0.)).unwrap();
            assert_eq!(fallback.events.pop_front().unwrap()["attempt"], attempt);
        }
        let error = fallback.retry(overloaded(), None).unwrap_err();
        assert_eq!(error.details.as_ref().unwrap()["name"], "ModelFallbackError");
        assert_eq!(error.details.unwrap()["retriesExhausted"], true);
        assert_eq!(fallback.attempt, 3);
        let mut ordinary = retry_stream(json!({}));
        for _ in 0..10 { ordinary.retry(overloaded(), Some(0.)).unwrap(); }
        let error = ordinary.retry(overloaded(), None).unwrap_err();
        assert_ne!(error.details.as_ref().unwrap()["name"], "ModelFallbackError");
        assert_eq!(error.details.unwrap()["retriesExhausted"], true);
        let mut background = retry_stream(json!({"providerOptions":{"querySource":"background"}}));
        let error = background.retry(overloaded(), None).unwrap_err();
        assert_eq!(error.details.unwrap()["retriesExhausted"], true);
        assert!(background.events.is_empty());
        assert_eq!(background.attempt, 0);
        let mut reset = retry_stream(json!({"providerOptions":{"fallbackModelAvailable":true}}));
        for status in [529,529,503,529,529] {
            reset.retry(provider_error("busy",Some(status),true,false),Some(0.)).unwrap();
        }
        assert_eq!(reset.attempt, 5);
        assert_eq!(reset.consecutive_overloads, 2);
        reset.cancellation.cancel();
        assert_eq!(reset.retry(overloaded(), None).unwrap_err().code, "ABORTED");
        assert_eq!(reset.attempt, 5);
    }

    #[tokio::test]
    async fn incomplete_json_fallback_exhausts_without_a_success_boundary() {
        use tokio::io::AsyncWriteExt;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let request = request_body(&mut socket).await;
            assert_eq!(request["stream"],false);
            let body = "{\"content\":[]}";
            socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
        });
        let provider = AnthropicProvider::new(json!({"apiKey":"k","baseUrl":format!("http://{address}")}),Arc::new(NoCallbacks),reqwest::Client::new());
        let mut stream = provider.stream(json!({"model":"m","messages":[],"maxTokens":64}),CancellationToken::new()).await.unwrap();
        stream.streaming_failures = 1;
        stream.attempt = 10;
        let error = stream.next().await.unwrap_err();
        assert_eq!(error.details.as_ref().unwrap()["retryable"],true);
        assert_eq!(error.details.unwrap()["retriesExhausted"],true);
        assert!(!stream.events.iter().any(|event|event["type"]=="message_stop"));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn a_missing_message_stop_does_not_replay_a_refusal() {
        use crate::session::NativeSession;
        use tokio::io::AsyncWriteExt;

        for (reason, partial, broken_body, observe) in [("refusal", false, false, false), ("refusal", false, false, true), ("refusal", true, true, true), ("end_turn", false, false, true)] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let mut events = vec![json!({"type":"message_start","message":{"id":"fixture","model":"fixture","usage":{"input_tokens":17,"output_tokens":0}}})];
            if partial {
                events.extend([
                    json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
                    json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Partial answer."}}),
                    json!({"type":"content_block_stop","index":0}),
                ]);
            }
            let mut delta = json!({"stop_reason":reason});
            if reason == "refusal" {
                delta["stop_details"] = json!({"type":"refusal","category":"cyber","explanation":"Provider explanation."});
            }
            events.push(json!({"type":"message_delta","delta":delta,"usage":{"output_tokens":3}}));
            let body: String = events.iter().map(|event| format!("data: {event}\n\n")).collect();
            let server = tokio::spawn(async move {
                let (mut socket, _) = listener.accept().await.unwrap();
                assert_eq!(request_body(&mut socket).await["stream"], true);
                let length = body.len() + usize::from(broken_body);
                socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n{body}").as_bytes()).await.unwrap();
                drop(socket);
                if reason == "end_turn" {
                    let (mut socket, _) = listener.accept().await.unwrap();
                    assert_eq!(request_body(&mut socket).await["stream"], false);
                    let body = json!({"id":"next","model":"fixture","stop_reason":"end_turn","content":[{"type":"text","text":"Recovered."}],"usage":{"input_tokens":11,"output_tokens":1}}).to_string();
                    socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
                }
            });
            let root = std::env::temp_dir().join(format!("halo-refusal-{}", uuid::Uuid::new_v4()));
            tokio::fs::create_dir(&root).await.unwrap();
            let session = NativeSession::new(json!({"apiKey":"fixture", "anthropicBaseUrl":format!("http://{address}"),
                "model":"fixture","cwd":root,"env":{"HOME":root,"CLAUDE_CONFIG_DIR":root.join("state")},
                "tools":[],"settingSources":[],"skillCatalog":[],"collaboration":false,"persistSession":false,
                "systemPrompt":"Test assistant.","usageEvents":observe,"turnEndChecks":{"completion":false,"openWork":false}})).unwrap();
            let mut retries = 0;
            let mut attempts = Vec::new();
            let result = tokio::time::timeout(Duration::from_secs(15), async {
                loop {
                    let envelope = session.next().await.unwrap().unwrap();
                    if envelope["kind"] == "ready" {
                        session.send(json!("Hello"), "input".into(), false).unwrap();
                        session.start_stream().unwrap();
                    }
                    if let Some(id) = envelope["eventId"].as_str() { session.event_consumed(id, None); }
                    let event = &envelope["event"];
                    if event["subtype"] == "api_retry" { retries += 1; }
                    if event["subtype"] == "request_attempt" { attempts.push(event.clone()); }
                    if event["type"] == "result" { break event.clone(); }
                }
            }).await;
            session.close();
            session.wait_closed().await.unwrap();
            tokio::fs::remove_dir_all(&root).await.unwrap();
            let result = result.expect("the turn must finish within the deadline");
            if reason == "refusal" {
                assert_eq!(attempts.len(), usize::from(observe));
                if observe {
                    let receipt = &attempts[0];
                    assert_eq!(receipt["attempt"], 1);
                    assert_eq!(receipt["outcome"], "succeeded");
                    assert_eq!(receipt["stop_reason"], "refusal");
                    assert_eq!(receipt["usage_raw"], json!({"input":17,"output":3}));
                    assert!(receipt["retry_reason"].is_null());
                }
                assert_eq!(retries, 0);
                assert_eq!(result["num_turns"], 1);
                assert_eq!(result["is_error"], !partial);
                assert_eq!(result["result"], if partial { "Partial answer." } else { "The model declined this request under its usage policy (cyber): Provider explanation." });
                assert_eq!(result["usage"]["input_tokens"].as_f64(), Some(17.0));
                assert_eq!(result["usage"]["output_tokens"].as_f64(), Some(3.0));
            } else {
                assert_eq!(attempts.len(), 2);
                assert_eq!(attempts[0]["request_id"], attempts[1]["request_id"]);
                assert_eq!(attempts[0]["outcome"], "failed");
                assert_eq!(attempts[1]["outcome"], "succeeded");
                assert_eq!(attempts[1]["retry_reason"], "non_streaming_fallback");
                assert_eq!(retries, 1);
                assert_eq!(result["is_error"], false);
                assert_eq!(result["result"], "Recovered.");
            }
            tokio::time::timeout(Duration::from_secs(2), server).await.expect("fixture server did not finish").unwrap();
        }
    }

    #[test]
    fn refusal_details_survive_both_shapes() {
        let streamed = map_event(&json!({
            "type": "message_delta",
            "delta": {
                "stop_reason": "refusal",
                "stop_sequence": null,
                "stop_details": {"type": "refusal", "category": "cyber", "explanation": "What it means."}
            }
        }))
        .unwrap();
        assert_eq!(streamed["stopReason"], "refusal");
        assert_eq!(streamed["stopDetails"]["category"], "cyber");
        assert_eq!(streamed["stopDetails"]["explanation"], "What it means.");

        let collected = non_streaming_events(
            &json!({
                "id": "m", "type": "message", "model": "claude", "content": [],
                "stop_reason": "refusal",
                "stop_details": {"type": "refusal", "category": "cyber", "explanation": "What it means."},
                "usage": {"input_tokens": 1, "output_tokens": 0}
            }),
            &json!({"model": "claude"}),
        );
        let delta = collected.iter().find(|event| event["type"] == "message_delta").unwrap();
        assert_eq!(delta["stopDetails"]["explanation"], "What it means.");
    }

    #[test]
    fn mapped_events_and_nonstreaming_fallback_match_baseline() {
        let fixtures: Value =
            serde_json::from_str(include_str!("fixtures/anthropic-baseline.json")).unwrap();
        for fixture in fixtures["events"].as_array().unwrap() {
            assert_eq!(
                stringify(&map_event(&fixture["input"]).unwrap_or(Value::Null)),
                stringify(&fixture["expected"])
            );
        }
        for fixture in fixtures["fallbacks"].as_array().unwrap() {
            assert_eq!(
                stringify(&json!(non_streaming_events(
                    &fixture["response"],
                    &fixture["request"]
                ))),
                stringify(&fixture["expected"]),
                "{}",
                fixture["name"]
            );
        }
    }
}
