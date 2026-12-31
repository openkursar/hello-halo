mod anthropic_payload;
pub mod anthropic_request;
pub mod cache;
pub mod provider;
pub mod transport;
pub mod model_quirks;
pub mod openai_request;
pub mod openai_stream;
pub mod anthropic_stream;
pub mod anthropic_response;
pub mod execution;
pub mod tool_calling;
pub mod stream_parser;
mod sse;
pub(crate) mod usage;

fn http_error_message(body: &serde_json::Value, receipt: Option<&mut usage::Attempt>) -> Option<String> {
    // Error bodies can echo a request. Only top-level counters belong to this attempt.
    if let Some(receipt) = receipt {
        receipt.input_usage(&body["usage"]);
    }
    [&body["error"]["message"], &body["error"]["error"]["message"], &body["message"], &body["detail"]]
        .into_iter()
        .find(|value| !value.is_null())
        .and_then(serde_json::Value::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

pub(crate) fn context_rejection_message(message: &str) -> bool {
    let message = message.to_lowercase();
    [
        "prompt is too long",
        "input is too long",
        "input tokens exceed the maximum",
        "输入长度超过模型最大限制",
        "超出最大上下文长度",
        "context_window_exceeded",
        "context_length_exceeded",
        "prompt_too_long",
        "maximum context length",
        "context window exceeded",
        "context window exhausted",
        "context window limit exceeded",
        "exceeds the context window",
        "exceeds the model's context window",
        "exceeds the available context size",
    ]
    .iter()
    .any(|phrase| message.contains(phrase))
}

fn context_rejection(status: u16, body: &str) -> bool {
    if !matches!(status, 400 | 413 | 422) {
        return false;
    }
    let Ok(value) = serde_json::from_str::<serde_json::Value>(body) else {
        return false;
    };
    [&value, &value["error"], &value["error"]["error"]].iter().any(|error| {
        ["code", "type"].iter().any(|key| {
            matches!(error[*key].as_str(), Some("context_length_exceeded" | "context_window_exceeded" | "prompt_too_long"))
        })
    })
}
