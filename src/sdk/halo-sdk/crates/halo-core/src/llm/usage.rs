use crate::{bridge::EventSink, error::Error};
use reqwest::{header::HeaderValue, Request, Response, Url};
use serde_json::{json, Map, Value};
use std::sync::{Arc, Mutex};

pub(crate) const REQUEST_HEADER: &str = "x-halo-usage-request";
pub(crate) const SESSION_HEADER: &str = "x-halo-usage-session";

struct Correlation {
    origin: Url,
    session: HeaderValue,
}

impl Correlation {
    fn parse(options: &Value) -> Option<Self> {
        let origin = Url::parse(options["trustedOrigin"].as_str()?).ok()?;
        if !matches!(origin.scheme(), "http" | "https") || !literal_loopback(&origin)
            || !origin.username().is_empty() || origin.password().is_some()
            || origin.path() != "/" || origin.query().is_some() || origin.fragment().is_some()
        {
            return None;
        }
        let key = options["sessionKey"].as_str()?;
        if key.is_empty() || key.len() > 256 || !key.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte)) {
            return None;
        }
        let mut session = HeaderValue::from_str(key).ok()?;
        session.set_sensitive(true);
        Some(Self { origin, session })
    }
}

fn literal_loopback(url: &Url) -> bool {
    url.host_str().and_then(|host| host.trim_matches(['[', ']']).parse::<std::net::IpAddr>().ok())
        .is_some_and(|address| address.is_loopback())
}

pub(crate) fn reserved_header(name: &str) -> bool {
    name.eq_ignore_ascii_case(REQUEST_HEADER) || name.eq_ignore_ascii_case(SESSION_HEADER)
}

#[derive(Default)]
struct Step {
    attempts: u32,
    retry: Option<(&'static str, &'static str)>,
}

pub(crate) struct RequestUsage {
    id: String,
    purpose: &'static str,
    correlation: Option<Correlation>,
    step: Mutex<Step>,
    sink: Arc<dyn EventSink>,
}

impl RequestUsage {
    pub(crate) fn new(options: &Value, purpose: &'static str, sink: impl FnOnce() -> Arc<dyn EventSink>) -> Option<Arc<Self>> {
        if options["usageEvents"] != true { return None; }
        let correlation = options.get("usageCorrelation").filter(|value| value.is_object()).and_then(Correlation::parse);
        if correlation.is_none() && options["usageCorrelation"].is_object() {
            tracing::warn!("Request usage headers disabled: invalid trusted loopback origin or correlation key");
        }
        Some(Arc::new(Self { id: request_id(), purpose, correlation, step: Mutex::default(), sink: sink() }))
    }

    pub(crate) fn id(&self) -> &str { &self.id }

    pub(crate) fn correlates(&self, url: &Url) -> bool {
        self.correlation.as_ref().is_some_and(|correlation| {
            url.origin() == correlation.origin.origin() && url.username().is_empty() && url.password().is_none()
        })
    }

    pub(crate) fn retry(&self, reason: &'static str, layer: &'static str) {
        self.step.lock().unwrap().retry = Some((reason, layer));
    }

    pub(crate) fn tag(&self, event: &mut Value, layer: Option<&str>) {
        event["request_id"] = json!(self.id);
        if let Some(layer) = layer { event["retry_layer"] = json!(layer); }
    }

    pub(super) fn start(&self, provider: &str, body: &Value, schema: UsageSchema, request: Option<&mut Request>, cancel: &tokio_util::sync::CancellationToken) -> Attempt {
        let (number, retry) = {
            let mut step = self.step.lock().unwrap();
            step.attempts += 1;
            let next = step.retry.take();
            (step.attempts, if step.attempts == 1 { None } else { next })
        };
        if let Some(request) = request.filter(|request| self.correlates(request.url())) {
            let mut value = HeaderValue::from_str(&format!("{};{number}", self.id)).unwrap();
            value.set_sensitive(true);
            request.headers_mut().insert(REQUEST_HEADER, value);
            request.headers_mut().insert(SESSION_HEADER, self.correlation.as_ref().unwrap().session.clone());
        }
        let reasoning = body["reasoning_effort"].as_str().or(body["output_config"]["effort"].as_str())
            .or(body["providerOptions"]["reasoning_effort"].as_str()).or(body["providerOptions"]["effort"].as_str())
            .filter(|effort| matches!(*effort, "low" | "medium" | "high" | "max"));
        Attempt {
            event: json!({"type":"system","subtype":"request_attempt","v":1,"request_id":self.id,"attempt":number,
                "purpose":self.purpose,"retry_reason":retry.map(|item|item.0),"retry_layer":retry.map(|item|item.1),
                "provider":provider,"model":body["model"].as_str().unwrap_or(""),"reasoning_effort":reasoning}),
            started_at: now(), first_token_at: None, provider_request_id: None, provider_request_id_placeholder: false, response_model: None,
            stop_reason: None, http_status: None, raw: Map::new(), schema,
            sink: self.sink.clone(), cancellation: cancel.clone(),
        }
    }
}

#[derive(Clone, Copy)]
pub(super) enum UsageSchema { Anthropic, OpenAi, Custom }

pub(super) struct Attempt {
    event: Value,
    started_at: i64,
    first_token_at: Option<i64>,
    provider_request_id: Option<String>,
    provider_request_id_placeholder: bool,
    response_model: Option<String>,
    stop_reason: Option<String>,
    http_status: Option<u16>,
    raw: Map<String, Value>,
    schema: UsageSchema,
    sink: Arc<dyn EventSink>,
    cancellation: tokio_util::sync::CancellationToken,
}

impl Drop for Attempt {
    fn drop(&mut self) {
        if !self.event.is_null() && self.cancellation.is_cancelled() {
            self.publish(Err(&Error::cancelled()));
        }
    }
}

impl Attempt {
    pub(super) fn http_response(&mut self, response: &Response) {
        self.http_status = Some(response.status().as_u16());
        for name in ["request-id", "x-request-id"] {
            for id in response.headers().get_all(name).iter().filter_map(|value| value.to_str().ok()) {
                self.record_provider_id(id);
            }
        }
    }

    pub(super) fn anthropic(&mut self, event: &Value) {
        match event["__event"].as_str().or(event["type"].as_str()) {
            Some("message_start") => {
                let message = &event["message"];
                self.identity(message);
                self.input_usage(&message["usage"]);
                self.stop(&message["stop_reason"]);
            }
            Some("message_delta") => {
                self.input_usage(&event["usage"]);
                self.stop(&event["delta"]["stop_reason"]);
            }
            Some("content_block_start") => {
                let block = &event["content_block"];
                if [&block["text"], &block["thinking"], &block["id"]].iter().any(|value| nonempty(value)) { self.token(); }
            }
            Some("content_block_delta") => {
                let delta = &event["delta"];
                if [&delta["text"], &delta["thinking"], &delta["partial_json"]].iter().any(|value| nonempty(value)) { self.token(); }
            }
            _ => {}
        }
    }

    pub(super) fn openai(&mut self, event: &Value) {
        if event.get("id").is_some() || event.get("model").is_some() { self.identity(event); }
        if let Some(usage) = event.get("usage") { self.input_usage(usage); }
        if let Some(choice) = event["choices"].as_array().and_then(|choices| choices.first()) {
            if let Some(reason) = choice["finish_reason"].as_str().filter(|reason| !reason.is_empty() && *reason != "null") {
                self.stop_reason = Some(super::openai_request::finish_reason(reason).into());
            }
            if self.first_token_at.is_none() {
                let content = choice.get("delta").or_else(|| choice.get("message"));
                if content.and_then(Value::as_object).is_some_and(|fields| fields.iter().any(|(key, value)| {
                    key != "role" && !value.is_null() && value.as_str() != Some("")
                })) { self.token(); }
            }
        }
    }

    pub(super) fn custom(&mut self, event: &Value) {
        match event["type"].as_str() {
            Some("message_start") => { self.identity(event); self.input_usage(&event["usage"]); }
            Some("message_delta") => { self.stop(&event["stopReason"]); self.input_usage(&event["usage"]); }
            Some("content_block_start" | "text_delta" | "reasoning_delta" | "thinking_delta" | "input_json_delta") => self.token(),
            _ => {}
        }
    }

    pub(super) fn complete_response(&mut self, response: &Value) {
        match self.schema {
            UsageSchema::OpenAi => self.openai(response),
            UsageSchema::Anthropic | UsageSchema::Custom => {
                self.identity(response);
                self.input_usage(&response["usage"]);
                self.stop(response.get("stopReason").unwrap_or(&response["stop_reason"]));
            }
        }
    }

    fn token(&mut self) {
        if self.first_token_at.is_none() { self.first_token_at = Some(now()); }
    }

    fn record_provider_id(&mut self, id: &str) {
        if id == "unknown" || id.strip_prefix("req_").is_some_and(|suffix| !suffix.is_empty() && suffix.bytes().all(|byte| byte.is_ascii_digit())) {
            self.provider_request_id_placeholder = true;
        } else if self.provider_request_id.is_none() && !id.is_empty() && id.len() <= 256 {
            self.provider_request_id = Some(id.into());
        }
    }

    fn identity(&mut self, response: &Value) {
        if let Some(id) = response["id"].as_str() { self.record_provider_id(id); }
        if let Some(model) = response["model"].as_str().filter(|model| !model.is_empty() && model.len() <= 256) {
            if self.response_model.as_deref() != Some(model) { self.response_model = Some(model.into()); }
        }
    }

    fn stop(&mut self, stop: &Value) {
        if let Some(stop) = stop.as_str().filter(|stop| !stop.is_empty() && stop.len() <= 64) {
            self.stop_reason = Some(stop.into());
        }
    }

    fn input_usage(&mut self, usage: &Value) {
        let fields = match self.schema {
            UsageSchema::OpenAi => [
                ("input", &usage["prompt_tokens"]), ("output", &usage["completion_tokens"]),
                ("cache_read", usage["prompt_tokens_details"].get("cached_tokens").filter(|value| !value.is_null())
                    .or_else(|| usage.get("cache_read_input_tokens").filter(|value| !value.is_null()))
                    .unwrap_or(&usage["prompt_cache_hit_tokens"])),
                ("cache_creation", &usage["cache_creation_input_tokens"]), ("reasoning", &usage["completion_tokens_details"]["reasoning_tokens"]),
            ],
            UsageSchema::Anthropic | UsageSchema::Custom => [
                ("input", &usage["input_tokens"]), ("output", &usage["output_tokens"]),
                ("cache_read", &usage["cache_read_input_tokens"]), ("cache_creation", &usage["cache_creation_input_tokens"]),
                ("reasoning", if matches!(self.schema, UsageSchema::Custom) { &usage["reasoning_tokens"] } else { &Value::Null }),
            ],
        };
        for (name, value) in fields {
            if let Some(tokens) = value.as_u64().or_else(|| value.as_f64().filter(|value| *value >= 0.0 && value.fract() == 0.0 && *value <= 9_007_199_254_740_991.0).map(|value| value as u64)) {
                self.raw.insert(name.into(), json!(tokens));
            }
        }
    }

    pub(super) async fn finish(mut self, result: Result<(), &Error>) { self.publish(result); }

    fn publish(&mut self, result: Result<(), &Error>) {
        let (outcome, error_kind, exhausted) = match result {
            Ok(()) => ("succeeded", None, false),
            Err(error) if error.is_abort() => ("cancelled", None, false),
            Err(error) => {
                let details = error.details.as_ref().unwrap_or(&Value::Null);
                ("failed", Some(error_kind(error_status(error))), details["retriesExhausted"] == true)
            }
        };
        self.event["response_model"] = json!(self.response_model);
        self.event["provider_request_id"] = json!(self.provider_request_id);
        if self.provider_request_id_placeholder {
            self.event["provider_request_id_placeholder"] = json!(true);
        }
        self.event["started_at"] = json!(self.started_at);
        self.event["first_token_at"] = json!(self.first_token_at);
        self.event["ended_at"] = json!(now());
        self.event["http_status"] = json!(self.http_status);
        self.event["stop_reason"] = json!(self.stop_reason);
        self.event["outcome"] = json!(outcome);
        self.event["error_kind"] = json!(error_kind);
        self.event["retries_exhausted"] = json!(exhausted);
        let inclusive = matches!(self.schema, UsageSchema::OpenAi) && !matches!(
            (self.raw.get("input").and_then(Value::as_u64), self.raw.get("cache_read").and_then(Value::as_u64)),
            (Some(input), Some(cache_read)) if cache_read > input
        );
        self.event["usage_inclusive_input"] = json!(inclusive);
        self.event["usage_raw"] = Value::Object(std::mem::take(&mut self.raw));
        if let Err(error) = self.sink.try_usage(std::mem::take(&mut self.event)) {
            tracing::warn!(code=%error.code, "Request usage frame delivery unavailable");
        }
    }
}

pub(crate) fn now() -> i64 { chrono::Utc::now().timestamp_millis() }

fn request_id() -> String {
    const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    let random = uuid::Uuid::new_v4().as_u128() & ((1u128 << 80) - 1);
    let mut data = ((now() as u128 & ((1u128 << 48) - 1)) << 80) | random;
    let mut out = [b'0'; 29];
    out[..3].copy_from_slice(b"rq_");
    for byte in out[3..].iter_mut().rev() {
        *byte = ALPHABET[(data & 31) as usize];
        data >>= 5;
    }
    String::from_utf8(out.to_vec()).unwrap()
}

fn nonempty(value: &Value) -> bool { value.as_str().is_some_and(|text| !text.is_empty()) }

fn error_status(error: &Error) -> Option<u64> {
    let details = error.details.as_ref()?;
    details["statusCode"].as_u64().or_else(|| details["status"].as_u64())
}

fn error_kind(status: Option<u64>) -> &'static str {
    match status {
        Some(401 | 403) => "authentication_failed",
        Some(402) => "billing_error",
        Some(429) => "rate_limit",
        Some(400 | 422) => "invalid_request",
        Some(status) if status >= 500 => "server_error",
        _ => "unknown",
    }
}

pub(crate) fn retry_reason(error: &Error) -> &'static str {
    match error_status(error) {
        Some(429) => "rate_limit",
        Some(529) => "overloaded",
        Some(status) if status >= 500 => "server_error",
        _ => "transport_error",
    }
}
