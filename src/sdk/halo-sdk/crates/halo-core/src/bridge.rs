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

#[derive(Default)]
pub(crate) struct ReceiptWindow(std::sync::atomic::AtomicU64);

impl ReceiptWindow {
    pub(crate) fn publish(&self, output: &tokio::sync::mpsc::Sender<Value>, kind: &str, mut event: Value) -> Result<()> {
        use std::sync::atomic::Ordering;
        let Ok(permit) = output.try_reserve() else { return self.dropped(); };
        if output.capacity() < 16 { return self.dropped(); }
        let dropped = self.0.swap(0, Ordering::Relaxed);
        if dropped > 0 { event["usage_dropped"] = dropped.into(); }
        let mut envelope = serde_json::json!({"kind":kind});
        envelope["event"] = event;
        permit.send(envelope);
        Ok(())
    }

    fn dropped(&self) -> Result<()> {
        if self.0.fetch_add(1, std::sync::atomic::Ordering::Relaxed) == 0 {
            tracing::warn!("Usage receipts unavailable under output pressure; carrying the gap to the next receipt");
        }
        Ok(())
    }
}

#[cfg(test)]
#[test]
fn optional_receipts_leave_capacity_for_execution_without_a_consumer() {
    let (output, mut receiver) = tokio::sync::mpsc::channel(20);
    let window = ReceiptWindow::default();
    for _ in 0..10 { window.publish(&output, "usage", Value::Null).unwrap(); }
    assert_eq!(output.capacity(), 16);
    output.try_send(Value::Bool(true)).unwrap();
    for _ in 0..4 { assert_eq!(receiver.try_recv().unwrap()["kind"], "usage"); }
    assert_eq!(receiver.try_recv().unwrap(), Value::Bool(true));
    window.publish(&output, "usage", serde_json::json!({})).unwrap();
    assert_eq!(receiver.try_recv().unwrap()["event"]["usage_dropped"], 6);
}

#[async_trait]
pub trait EventSink: Send + Sync {
    async fn emit(&self, event: Value) -> Result<()>;
    fn observes_input(&self) -> bool { false }
    fn try_usage(&self, _event: Value) -> Result<()> {
        Err(crate::error::Error::new("USAGE_UNAVAILABLE", "This output does not accept usage receipts"))
    }
}
