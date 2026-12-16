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
