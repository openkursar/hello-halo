use crate::error::Result;
use async_trait::async_trait;
use serde_json::Value;
use tokio_util::sync::CancellationToken;

/// Host-scoped capabilities; execution owners retain their own request and session state.
#[derive(Clone, Default)]
pub struct HostServices {
    pub code_search_pool: Option<std::sync::Arc<crate::search::CodeSearchPool>>,
    pub http_trust: Option<std::sync::Arc<crate::http::HostTrust>>,
}

#[async_trait]
pub trait HostBridge: Send + Sync {
    fn resource_activity(&self)->Option<std::sync::Arc<crate::resource_activity::ResourceActivity>> { None }
    fn code_search_pool(&self)->Option<std::sync::Arc<crate::search::CodeSearchPool>> { None }
    fn http_trust(&self)->Option<std::sync::Arc<crate::http::HostTrust>> { None }
    async fn call(
        &self,
        method: &str,
        params: Value,
        cancellation: &CancellationToken,
    ) -> Result<Value>;

    /// Data calls preserve JavaScript values; control-only hosts must opt in explicitly.
    async fn call_data(
        &self,
        _method: &str,
        _params: crate::js::value::JsValue,
        _cancellation: &CancellationToken,
    ) -> Result<crate::js::value::JsValue> {
        Err(crate::error::Error::new(
            "HOST_DATA_UNSUPPORTED",
            "The host does not support lossless data callbacks",
        ))
    }
}

pub(crate) fn try_usage_envelope(output: &tokio::sync::mpsc::Sender<Value>, kind: &str, event: Value) -> Result<()> {
    let permit = output.try_reserve().map_err(|error| crate::error::Error::new("USAGE_UNAVAILABLE", error.to_string()))?;
    if output.capacity() < 16 {
        return Err(crate::error::Error::new("USAGE_BACKPRESSURE", "Output capacity reserved for execution events"));
    }
    permit.send(serde_json::json!({"kind":kind,"event":event}));
    Ok(())
}

#[cfg(test)]
#[test]
fn optional_receipts_leave_capacity_for_execution_without_a_consumer() {
    let (output, mut receiver) = tokio::sync::mpsc::channel(20);
    for _ in 0..4 { try_usage_envelope(&output, "usage", Value::Null).unwrap(); }
    assert_eq!(try_usage_envelope(&output, "usage", Value::Null).unwrap_err().code, "USAGE_BACKPRESSURE");
    assert_eq!(output.capacity(), 16);
    output.try_send(Value::Bool(true)).unwrap();
    for _ in 0..4 { assert_eq!(receiver.try_recv().unwrap()["kind"], "usage"); }
    assert_eq!(receiver.try_recv().unwrap(), Value::Bool(true));
}

#[async_trait]
pub trait EventSink: Send + Sync {
    async fn emit(&self, event: Value) -> Result<()>;
    fn try_usage(&self, _event: Value) -> Result<()> {
        Err(crate::error::Error::new("USAGE_UNAVAILABLE", "This output does not accept usage receipts"))
    }
}
