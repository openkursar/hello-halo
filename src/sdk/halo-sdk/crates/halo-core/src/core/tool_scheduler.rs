use super::{
    hooks,
    tool_execution::{Execution, Prepared},
};
use crate::error::{Error, Result};
use futures::{future::BoxFuture, stream::FuturesUnordered, FutureExt, StreamExt};
use serde_json::Value;
use std::{
    collections::{BTreeMap, VecDeque},
    sync::Arc,
};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

struct PendingCall {
    index: usize,
    call: Value,
    unreadable: Option<String>,
    format_recovery: bool,
    exclusive: bool,
    requested_at: i64,
}

pub struct ToolScheduler {
    sender: Option<mpsc::UnboundedSender<(Value, Option<String>, bool, i64)>>,
    task: tokio::task::JoinHandle<Result<Vec<Value>>>,
    cancellation: CancellationToken,
    usage_events: bool,
}

impl ToolScheduler {
    pub fn new(execution: Arc<Execution>) -> Self {
        let (sender, mut receiver) = mpsc::unbounded_channel::<(Value, Option<String>, bool, i64)>();
        let cancellation = execution.cancellation.clone();
        let usage_events = execution.usage_events.is_some();
        let task = crate::runtime::spawn(async move {
            let configured = execution.options["env"]["HALO_MAX_TOOL_CONCURRENCY"]
                .as_str()
                .map(str::to_owned)
                .or_else(|| std::env::var("HALO_MAX_TOOL_CONCURRENCY").ok())
                .unwrap_or_default();
            let cap = configured
                .trim()
                .parse::<f64>()
                .ok()
                .filter(|n| n.fract() == 0.0 && *n > 0.0 && *n <= 9_007_199_254_740_991.0)
                .unwrap_or(10.0) as usize;
            let has_tool_hooks = hooks::has_tool_hooks(&execution.options, None);
            let mut queue = VecDeque::<PendingCall>::new();
            let mut active =
                FuturesUnordered::<BoxFuture<'static, (usize, bool, Result<Value>)>>::new();
            let mut preparing: Option<BoxFuture<'static, Result<(usize, bool, Prepared)>>> = None;
            let mut ready = None;
            let mut results = BTreeMap::new();
            let mut next = 0usize;
            let mut closed = false;
            let mut exclusive = false;
            let mut failure = None;
            loop {
                if failure.is_none() && !exclusive && active.len() < cap {
                    if let Some((index, safe, prepared)) = ready.take() {
                        if safe || active.is_empty() {
                            let execution = execution.clone();
                            exclusive = !safe;
                            active.push(
                                async move { (index, safe, execution.run(prepared).await) }.boxed(),
                            );
                            continue;
                        }
                        ready = Some((index, safe, prepared));
                    } else if preparing.is_none()
                        && (active.is_empty() || queue.front().is_some_and(|pending| !pending.exclusive))
                    {
                        if let Some(pending) = queue.pop_front() {
                            let execution = execution.clone();
                            preparing = Some(
                                async move {
                                    let prepared = execution
                                        .prepare_at(pending.call, pending.unreadable.as_deref(), pending.format_recovery, pending.requested_at)
                                        .await?;
                                    // Classify the effective input even when hooks require isolation.
                                    let safe = execution.concurrency_safe(&prepared.call).await && !pending.exclusive;
                                    Ok((pending.index, safe, prepared))
                                }
                                .boxed(),
                            );
                        }
                    }
                }
                if closed
                    && active.is_empty()
                    && preparing.is_none()
                    && (failure.is_some() || (queue.is_empty() && ready.is_none()))
                {
                    break;
                }
                tokio::select! {
                    _ = execution.cancellation.cancelled(), if failure.is_none() => {
                        failure = Some(Error::cancelled()); closed = true;
                    }
                    incoming = receiver.recv(), if !closed => {
                        match incoming {
                            Some((call, unreadable, format_recovery, requested_at)) => {
                                let exclusive = has_tool_hooks && !execution.is_unhooked_read(&call);
                                queue.push_back(PendingCall { index: next, call, unreadable, format_recovery, exclusive, requested_at });
                                next += 1;
                            }
                            None => closed = true,
                        }
                    }
                    prepared = async { preparing.as_mut().unwrap().await }, if preparing.is_some() => {
                        preparing = None;
                        match prepared {
                            Ok(prepared) if failure.is_none() => ready = Some(prepared),
                            Ok((_, _, prepared)) => execution.cancel_unstarted(&prepared).await,
                            Err(error) => { failure.get_or_insert(error); execution.cancellation.cancel(); closed = true; }
                        }
                    }
                    completed = active.next(), if !active.is_empty() => {
                        let (index,safe,result) = completed.unwrap();
                        if !safe { exclusive = false; }
                        match result { Ok(result) => { results.insert(index,result); }, Err(error) => { failure.get_or_insert(error); execution.cancellation.cancel(); closed = true; } }
                    }
                }
                if failure.is_some() && (!queue.is_empty() || ready.is_some() || !receiver.is_closed() || !receiver.is_empty()) {
                    receiver.close();
                    let queued = queue.len() + receiver.len() + usize::from(ready.is_some());
                    let budget = if usage_events { queued.min(64) } else { 0 };
                    let mut remaining = budget;
                    if let Some((_, _, prepared)) = ready.take().filter(|_| remaining > 0) {
                        execution.cancel_unstarted(&prepared).await;
                        remaining -= 1;
                    }
                    for pending in queue.drain(..).take(remaining) {
                        execution.cancel_queued(pending.call, pending.requested_at).await;
                        remaining -= 1;
                    }
                    while remaining > 0 {
                        let Ok((call, _, _, requested_at)) = receiver.try_recv() else { break; };
                        execution.cancel_queued(call, requested_at).await;
                        remaining -= 1;
                    }
                    while receiver.try_recv().is_ok() {}
                    if queued > 0 {
                        tracing::warn!(queued, running=active.len(), usage_omitted=if usage_events { queued - budget } else { 0 }, "Queued tool calls discarded because execution stopped");
                    }
                }
            }
            if let Some(error) = failure {
                Err(error)
            } else {
                Ok(results.into_values().collect())
            }
        });
        Self {
            sender: Some(sender),
            task,
            cancellation,
            usage_events,
        }
    }
    pub fn enqueue(&self, call: Value, unreadable: Option<String>, format_recovery: bool) -> Result<()> {
        if self.cancellation.is_cancelled() {
            return Err(Error::cancelled());
        }
        self.sender
            .as_ref()
            .ok_or_else(|| Error::new("SCHEDULER_CLOSED", "Tool scheduler is closed"))?
            .send((call, unreadable, format_recovery, if self.usage_events { crate::llm::usage::now() } else { 0 }))
            .map_err(|_| Error::new("SCHEDULER_CLOSED", "Tool scheduler is closed"))
    }
    pub fn stop(&self) {
        self.cancellation.cancel();
    }
    pub async fn finish(mut self) -> Result<Vec<Value>> {
        self.sender.take();
        (&mut self.task)
            .await
            .map_err(|error| Error::new("TOOL_SCHEDULER", error.to_string()))?
    }
}

impl Drop for ToolScheduler {
    fn drop(&mut self) {
        if !self.task.is_finished() {
            self.cancellation.cancel();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::tool_execution::tests::{call, fixture, request, Request};
    use serde_json::json;

    async fn start(receiver: &mut mpsc::UnboundedReceiver<Request>, id: &str) -> Request {
        request(receiver, "tools.concurrencySafe").await.reply.send(Ok(json!(true))).unwrap();
        let operation = request(receiver, "tools.execute").await;
        assert_eq!(operation.params["context"]["toolUseId"], id);
        operation
    }
    fn complete(operation: Request) {
        let id = operation.params["context"]["toolUseId"].clone();
        operation.reply.send(Ok(json!({"content":id,"isError":false}))).unwrap();
    }
    async fn quiet(receiver: &mut mpsc::UnboundedReceiver<Request>) {
        assert!(tokio::time::timeout(std::time::Duration::from_millis(20), receiver.recv()).await.is_err());
    }
    struct InputOnProgress(tokio::sync::watch::Sender<bool>);
    #[async_trait::async_trait]
    impl crate::bridge::EventSink for InputOnProgress {
        async fn emit(&self, _event: Value) -> Result<()> {
            self.0.send_replace(true);
            Ok(())
        }
    }

    #[tokio::test]
    async fn live_input_before_preparation_and_during_progress_obeys_the_same_result_budget() {
        let (mut execution, mut receiver, events) = fixture(json!({"toolResultBudget":8}));
        let (sender, signal) = tokio::sync::watch::channel(false);
        let owner = Arc::get_mut(&mut execution).unwrap();
        Arc::get_mut(&mut owner.tools).unwrap().attach_live_input(signal);
        owner.events = Arc::new(InputOnProgress(sender));
        owner.usage_events = Some(events.clone());
        let scheduler = ToolScheduler::new(execution.clone());
        scheduler.enqueue(call("progress", "Exclusive"), None, false).unwrap();
        scheduler.enqueue(call("early", "Exclusive"), None, false).unwrap();
        let results = tokio::time::timeout(std::time::Duration::from_secs(3), scheduler.finish()).await.unwrap().unwrap();
        assert!(receiver.try_recv().is_err());
        assert_eq!(results.len(), 2);
        assert_eq!(results[0]["content"], results[1]["content"]);
        let receipts = events.0.lock().unwrap();
        assert_eq!(receipts.len(), 2);
        for (result, receipt) in results.into_iter().zip(receipts.iter()) {
            assert_eq!(receipt["tool_use_id"], result["toolUseId"]);
            assert_eq!(receipt["outcome"], "cancelled");
            assert!(receipt["started_at"].is_null());
            assert_eq!(result["isError"], true);
            assert!(result["content"].as_str().unwrap().encode_utf16().count() <= 8);
            assert_eq!(execution.completed.lock().unwrap()[result["toolUseId"].as_str().unwrap()], result);
        }
    }

    #[tokio::test]
    async fn live_input_during_permission_preserves_running_work_and_defers_the_rest() {
        let (mut execution, mut receiver, events) = fixture(json!({
            "permissionMode":"default", "canUseTool":{"__haloSdkNativeCallback":"permission"}
        }));
        let (sender, signal) = tokio::sync::watch::channel(false);
        let tools = &mut Arc::get_mut(&mut execution).unwrap().tools;
        Arc::get_mut(tools).unwrap().attach_live_input(signal);
        let scheduler = ToolScheduler::new(execution.clone());
        scheduler.enqueue(call("0", "Safe"), None, false).unwrap();
        let allow = || Ok(json!({"result":{"behavior":"allow"}}));
        request(&mut receiver, "permissions.call").await.reply.send(allow()).unwrap();
        let first = start(&mut receiver, "0").await;
        scheduler.enqueue(call("1", "Exclusive"), None, false).unwrap();
        scheduler.enqueue(call("2", "Safe"), None, false).unwrap();
        let permission = request(&mut receiver, "permissions.call").await;
        sender.send_replace(true);
        permission.reply.send(allow()).unwrap();
        complete(first);
        let results = tokio::time::timeout(std::time::Duration::from_secs(3), scheduler.finish()).await.unwrap().unwrap();
        assert_eq!(results.len(), 3);
        assert_eq!(results[0]["content"], "0");
        for (index, result) in results.iter().enumerate().skip(1) {
            assert_eq!(result["toolUseId"], index.to_string());
            assert_eq!(result["isError"], true);
            assert!(result["content"].as_str().unwrap().contains("not executed"));
        }
        assert!(events.0.lock().unwrap().iter().all(|event| event["tool_use_id"] == "0"));
        assert!(receiver.try_recv().is_err());
        assert!(!execution.cancellation.is_cancelled());
    }

    #[tokio::test]
    async fn safe_calls_overlap_refill_capacity_and_retain_admission_order() {
        let (execution, mut receiver, _) = fixture(json!({"env":{"HALO_MAX_TOOL_CONCURRENCY":"2"}}));
        let scheduler = ToolScheduler::new(execution);
        scheduler.enqueue(call("0", "Safe"), None, false).unwrap();
        let first = start(&mut receiver, "0").await;
        scheduler.enqueue(call("1", "Safe"), None, false).unwrap();
        let second = start(&mut receiver, "1").await;
        scheduler.enqueue(call("2", "Safe"), None, false).unwrap();
        quiet(&mut receiver).await;
        complete(second);
        complete(start(&mut receiver, "2").await);
        complete(first);
        let results = scheduler.finish().await.unwrap();
        assert_eq!(results.iter().map(|v| v["content"].as_str().unwrap()).collect::<Vec<_>>(), ["0", "1", "2"]);
    }
    #[tokio::test]
    async fn exclusive_calls_drain_active_work_and_block_later_calls() {
        let (execution, mut receiver, _) = fixture(json!({}));
        let scheduler = ToolScheduler::new(execution);
        scheduler.enqueue(call("0", "Safe"), None, false).unwrap();
        let first = start(&mut receiver, "0").await;
        scheduler.enqueue(call("1", "Exclusive"), None, false).unwrap();
        scheduler.enqueue(call("2", "Safe"), None, false).unwrap();
        quiet(&mut receiver).await;
        complete(first);
        let exclusive = request(&mut receiver, "tools.execute").await;
        assert_eq!(exclusive.params["context"]["toolUseId"], "1");
        quiet(&mut receiver).await;
        complete(exclusive);
        complete(start(&mut receiver, "2").await);
        assert_eq!(scheduler.finish().await.unwrap().len(), 3);
    }
    #[tokio::test]
    async fn exclusive_barrier_survives_an_empty_queue() {
        let (execution, mut receiver, _) = fixture(json!({}));
        let scheduler = ToolScheduler::new(execution);
        scheduler.enqueue(call("0", "Exclusive"), None, false).unwrap();
        let exclusive = request(&mut receiver, "tools.execute").await;
        scheduler.enqueue(call("1", "Safe"), None, false).unwrap();
        quiet(&mut receiver).await;
        complete(exclusive);
        complete(start(&mut receiver, "1").await);
        assert_eq!(scheduler.finish().await.unwrap().len(), 2);
    }
    #[tokio::test]
    async fn independent_schedulers_overlap_exclusive_calls() {
        let (first, mut a, _) = fixture(json!({}));
        let (second, mut b, _) = fixture(json!({}));
        let first = ToolScheduler::new(first);
        let second = ToolScheduler::new(second);
        first.enqueue(call("0", "Exclusive"), None, false).unwrap();
        second.enqueue(call("1", "Exclusive"), None, false).unwrap();
        let a = request(&mut a, "tools.execute").await;
        let b = request(&mut b, "tools.execute").await;
        complete(a);
        complete(b);
        assert_eq!(first.finish().await.unwrap().len(), 1);
        assert_eq!(second.finish().await.unwrap().len(), 1);
    }
    #[tokio::test]
    async fn interrupted_queue_has_bounded_receipts_and_runs_no_waiting_tool() {
        let (mut execution, mut receiver, events) = fixture(json!({}));
        std::sync::Arc::get_mut(&mut execution).unwrap().usage_events = Some(events.clone());
        let scheduler = ToolScheduler::new(execution);
        scheduler.enqueue(call("active", "Exclusive"), None, false).unwrap();
        let active = request(&mut receiver, "tools.execute").await;
        for index in 0..300 { scheduler.enqueue(call(&index.to_string(), "Exclusive"), None, false).unwrap(); }
        scheduler.stop();
        assert!(scheduler.finish().await.unwrap_err().is_abort());
        drop(active);
        assert!(receiver.try_recv().is_err());
        let frames = events.0.lock().unwrap();
        let receipts: Vec<_> = frames.iter().filter(|frame| frame["subtype"] == "tool_outcome").collect();
        assert_eq!(receipts.len(), 65);
        assert!(receipts.iter().all(|frame| frame["outcome"] == "cancelled"));
    }
    #[tokio::test]
    async fn cancelled_turn_and_empty_producer_start_no_work() {
        let (execution, mut receiver, _) = fixture(json!({}));
        execution.cancellation.cancel();
        let scheduler = ToolScheduler::new(execution);
        assert!(scheduler.enqueue(call("0", "Safe"), None, false).is_err());
        match scheduler.finish().await {
            Ok(results) => assert!(results.is_empty()),
            Err(error) => assert!(error.is_abort()),
        }
        assert!(receiver.try_recv().is_err());
        let (execution, mut receiver, _) = fixture(json!({}));
        assert!(ToolScheduler::new(execution).finish().await.unwrap().is_empty());
        assert!(receiver.try_recv().is_err());
    }
    #[tokio::test]
    async fn cancellation_during_preparation_prevents_active_and_queued_calls() {
        let (execution, mut receiver, _) = fixture(json!({"permissionMode":"default","canUseTool":{"__haloSdkNativeCallback":"permission"}}));
        let scheduler = ToolScheduler::new(execution);
        scheduler.enqueue(call("0", "Safe"), None, false).unwrap();
        scheduler.enqueue(call("1", "Safe"), None, false).unwrap();
        let permission = request(&mut receiver, "permissions.call").await;
        scheduler.stop();
        assert!(scheduler.finish().await.unwrap_err().is_abort());
        drop(permission);
        assert!(receiver.try_recv().is_err());
    }
    #[tokio::test]
    async fn environment_limits_accept_positive_integers_and_reject_invalid_values() {
        for (value, cap) in [("",10), ("4",4), ("0",10), ("-2",10), ("many",10), ("1.5",10), ("4workers",10), ("Infinity",10), ("9007199254740992",10)] {
            let (execution, mut receiver, _) = fixture(json!({"env":{"HALO_MAX_TOOL_CONCURRENCY":value}}));
            let scheduler = ToolScheduler::new(execution);
            let mut running = Vec::new();
            for index in 0..cap {
                scheduler.enqueue(call(&index.to_string(), "Safe"), None, false).unwrap();
                running.push(start(&mut receiver, &index.to_string()).await);
            }
            scheduler.enqueue(call(&cap.to_string(), "Safe"), None, false).unwrap();
            quiet(&mut receiver).await;
            complete(running.pop().unwrap());
            complete(start(&mut receiver, &cap.to_string()).await);
            for operation in running { complete(operation); }
            assert_eq!(scheduler.finish().await.unwrap().len(), cap + 1);
        }
    }
    #[tokio::test]
    async fn failed_classification_uses_exclusive_admission() {
        let (execution, mut receiver, _) = fixture(json!({}));
        let scheduler = ToolScheduler::new(execution);
        scheduler.enqueue(call("0", "Safe"), None, false).unwrap();
        scheduler.enqueue(call("1", "Safe"), None, false).unwrap();
        request(&mut receiver, "tools.concurrencySafe").await.reply.send(Err(Error::new("TEST", "Cannot classify"))).unwrap();
        let first = request(&mut receiver, "tools.execute").await;
        quiet(&mut receiver).await;
        complete(first);
        complete(start(&mut receiver, "1").await);
        assert_eq!(scheduler.finish().await.unwrap().len(), 2);
    }
    #[tokio::test]
    async fn permissions_prepare_in_order_and_classification_uses_effective_input() {
        let (execution, mut receiver, _) = fixture(json!({"permissionMode":"default","canUseTool":{"__haloSdkNativeCallback":"permission"}}));
        let scheduler = ToolScheduler::new(execution);
        scheduler.enqueue(call("0", "Safe"), None, false).unwrap();
        scheduler.enqueue(call("1", "Safe"), None, false).unwrap();
        let permission = request(&mut receiver, "permissions.call").await;
        assert_eq!(permission.params["toolUseId"], "0");
        quiet(&mut receiver).await;
        permission.reply.send(Ok(json!({"result":{"behavior":"allow","updatedInput":{"value":"effective"}}}))).unwrap();
        let classification = request(&mut receiver, "tools.concurrencySafe").await;
        assert_eq!(classification.params["input"]["value"], "effective");
        classification.reply.send(Ok(json!(false))).unwrap();
        let first = request(&mut receiver, "tools.execute").await;
        quiet(&mut receiver).await;
        complete(first);
        let permission = request(&mut receiver, "permissions.call").await;
        assert_eq!(permission.params["toolUseId"], "1");
        permission.reply.send(Ok(json!({"result":{"behavior":"allow"}}))).unwrap();
        complete(start(&mut receiver, "1").await);
        assert_eq!(scheduler.finish().await.unwrap().len(), 2);
    }

    #[tokio::test]
    async fn unrelated_hooks_preserve_individual_permissions_and_cancellation() {
        let (execution, mut receiver, _) = fixture(json!({
            "env":{"HALO_MAX_TOOL_CONCURRENCY":"2"},
            "permissionMode":"default", "canUseTool":{"__haloSdkNativeCallback":"permission"},
            "hooks":{
                "PreToolUse":[{"matcher":"Write","hooks":[{"__haloSdkNativeCallback":"pre"}]}],
                "PostToolUse":[{"matcher":"Bash","hooks":[{"__haloSdkNativeCallback":"post"}]}]
            }
        }));
        let scheduler = ToolScheduler::new(execution.clone());
        scheduler.enqueue(call("0", "Safe"), None, false).unwrap();
        let allow = request(&mut receiver, "permissions.call").await;
        allow.reply.send(Ok(json!({"result":{"behavior":"allow"}}))).unwrap();
        let first = start(&mut receiver, "0").await;
        scheduler.enqueue(call("1", "Safe"), None, false).unwrap();
        let deny = request(&mut receiver, "permissions.call").await;
        assert_eq!(deny.params["toolUseId"], "1");
        deny.reply.send(Ok(json!({"result":{"behavior":"deny"}}))).unwrap();
        request(&mut receiver, "tools.concurrencySafe").await.reply.send(Ok(json!(true))).unwrap();
        scheduler.enqueue(call("2", "Safe"), None, false).unwrap();
        let pending = request(&mut receiver, "permissions.call").await;
        assert_eq!(pending.params["toolUseId"], "2");
        assert_eq!(execution.completed.lock().unwrap()["1"]["isError"], true);
        scheduler.stop();
        assert!(scheduler.finish().await.unwrap_err().is_abort());
        assert!(first.reply.is_closed() && pending.reply.is_closed());
        assert!(receiver.try_recv().is_err());
    }

    #[tokio::test]
    async fn a_permission_rewrite_can_make_an_unhooked_read_exclusive() {
        let (execution, mut receiver, _) = fixture(json!({
            "env":{"HALO_MAX_TOOL_CONCURRENCY":"3"},
            "permissionMode":"default", "canUseTool":{"__haloSdkNativeCallback":"permission"},
            "hooks":{"PreToolUse":[{"matcher":"Write","hooks":[{"__haloSdkNativeCallback":"pre"}]}]}
        }));
        let scheduler = ToolScheduler::new(execution);
        scheduler.enqueue(call("0", "Safe"), None, false).unwrap();
        let allow = || Ok(json!({"result":{"behavior":"allow"}}));
        request(&mut receiver, "permissions.call").await.reply.send(allow()).unwrap();
        let first = start(&mut receiver, "0").await;
        scheduler.enqueue(call("1", "Safe"), None, false).unwrap();
        scheduler.enqueue(call("2", "Safe"), None, false).unwrap();
        let permission = request(&mut receiver, "permissions.call").await;
        assert_eq!(permission.params["toolUseId"], "1");
        permission.reply.send(Ok(json!({"result":{"behavior":"allow","updatedInput":{"value":"exclusive"}}}))).unwrap();
        let classification = request(&mut receiver, "tools.concurrencySafe").await;
        assert_eq!(classification.params["input"]["value"], "exclusive");
        classification.reply.send(Ok(json!(false))).unwrap();
        quiet(&mut receiver).await;
        complete(first);
        let other = request(&mut receiver, "tools.execute").await;
        assert_eq!(other.params["input"]["value"], "exclusive");
        quiet(&mut receiver).await;
        complete(other);
        request(&mut receiver, "permissions.call").await.reply.send(allow()).unwrap();
        complete(start(&mut receiver, "2").await);
        assert_eq!(scheduler.finish().await.unwrap().len(), 3);
    }

    async fn finish_hook(receiver: &mut mpsc::UnboundedReceiver<Request>, hook: Request, result: Value) {
        hook.reply.send(Ok(json!({"result":result}))).unwrap();
        let release = request(receiver, "hooks.release").await;
        assert_eq!(release.params["chainId"], hook.params["chainId"]);
        release.reply.send(Ok(Value::Null)).unwrap();
    }

    #[tokio::test]
    async fn unscoped_wildcard_and_unknown_matchers_serialize_safe_calls() {
        for pattern in [None, Some(json!("")), Some(json!("*")), Some(json!({"unknown":true}))] {
            let mut group = json!({"hooks":[{"__haloSdkNativeCallback":"pre"}]});
            if let Some(pattern) = pattern {
                group["matcher"] = pattern;
            }
            let (execution, mut receiver, _) = fixture(json!({"hooks":{"PreToolUse":[group]}}));
            let scheduler = ToolScheduler::new(execution);
            scheduler.enqueue(call("0", "Safe"), None, false).unwrap();
            let hook = request(&mut receiver, "hooks.call").await;
            finish_hook(&mut receiver, hook, json!({})).await;
            let first = start(&mut receiver, "0").await;
            scheduler.enqueue(call("1", "Safe"), None, false).unwrap();
            quiet(&mut receiver).await;
            complete(first);
            let hook = request(&mut receiver, "hooks.call").await;
            finish_hook(&mut receiver, hook, json!({})).await;
            complete(start(&mut receiver, "1").await);
            assert_eq!(scheduler.finish().await.unwrap().len(), 2);
        }
    }

    #[tokio::test]
    async fn malformed_hook_configuration_does_not_enable_overlap() {
        let (execution, mut receiver, _) = fixture(json!({
            "hooks":{"PostToolUse":{"matcher":"Bash","hooks":[]}}
        }));
        let scheduler = ToolScheduler::new(execution);
        scheduler.enqueue(call("0", "Safe"), None, false).unwrap();
        let first = start(&mut receiver, "0").await;
        scheduler.enqueue(call("1", "Safe"), None, false).unwrap();
        quiet(&mut receiver).await;
        complete(first);
        complete(start(&mut receiver, "1").await);
        assert_eq!(scheduler.finish().await.unwrap().len(), 2);
    }

    fn supply_tools(execution: &mut Arc<Execution>, mut tools: Vec<Value>) {
        for tool in &mut tools {
            tool["inputSchema"] = json!({"type":"object"});
            tool["isConcurrencySafe"] = json!({"__haloSdkNativeCallback":"safe"});
        }
        let owner = Arc::get_mut(execution).unwrap();
        owner.tools.replace_supplied_tools(tools).unwrap();
        owner.definitions = owner.tools.selected_tools();
    }

    #[tokio::test]
    async fn scoped_hooks_only_relax_admission_for_explicit_noninteractive_reads() {
        for tool in [
            json!({"name":"Other","permissionLevel":"write"}),
            json!({"name":"Other","permissionLevel":"execute"}),
            json!({"name":"Other","permissionLevel":"none"}),
            json!({"name":"Other"}),
            json!({"name":"Other","permissionLevel":"readonly","requiresUserInteraction":true}),
        ] {
            let (mut execution, mut receiver, _) = fixture(json!({
                "hooks":{"PreToolUse":[{"matcher":"Write","hooks":[{"__haloSdkNativeCallback":"pre"}]}]}
            }));
            supply_tools(&mut execution, vec![json!({"name":"Read","permissionLevel":"readonly"}), tool]);
            let scheduler = ToolScheduler::new(execution);
            scheduler.enqueue(call("0", "Read"), None, false).unwrap();
            let first = start(&mut receiver, "0").await;
            scheduler.enqueue(call("1", "Other"), None, false).unwrap();
            scheduler.enqueue(call("2", "Read"), None, false).unwrap();
            quiet(&mut receiver).await;
            complete(first);
            let other = start(&mut receiver, "1").await;
            quiet(&mut receiver).await;
            complete(other);
            complete(start(&mut receiver, "2").await);
            assert_eq!(scheduler.finish().await.unwrap().len(), 3);
        }
    }

    #[tokio::test]
    async fn matching_safe_calls_drain_reads_and_block_later_work_through_hooks() {
        for (event, pattern) in [("PreToolUse", "Grep"), ("PostToolUse", "Gr*"), ("PostToolUseFailure", "Grep")] {
            let (mut execution, mut receiver, _) = fixture(json!({
                "env":{"HALO_MAX_TOOL_CONCURRENCY":"3"},
                "hooks":{event:[
                    {"matcher":"Write","hooks":[{"__haloSdkNativeCallback":"unrelated"}]},
                    {"matcher":pattern,"hooks":[{"__haloSdkNativeCallback":"matched"}]}
                ]}
            }));
            let tools = ["Read", "Grep", "Glob"].map(|name| json!({"name":name,"permissionLevel":"readonly"}));
            supply_tools(&mut execution, tools.into());
            let scheduler = ToolScheduler::new(execution);
            scheduler.enqueue(call("0", "Read"), None, false).unwrap();
            let first = start(&mut receiver, "0").await;
            scheduler.enqueue(call("1", "Glob"), None, false).unwrap();
            let second = start(&mut receiver, "1").await;
            scheduler.enqueue(call("2", "Grep"), None, false).unwrap();
            scheduler.enqueue(call("3", "Read"), None, false).unwrap();
            complete(second);
            quiet(&mut receiver).await;
            complete(first);

            if event == "PreToolUse" {
                let hook = request(&mut receiver, "hooks.call").await;
                assert_eq!(hook.params["callbackId"], "matched");
                finish_hook(&mut receiver, hook, json!({"updatedInput":{"value":"changed"}})).await;
            }
            let classification = request(&mut receiver, "tools.concurrencySafe").await;
            let value = if event == "PreToolUse" { "changed" } else { "original" };
            assert_eq!(classification.params["input"]["value"], value);
            classification.reply.send(Ok(json!(true))).unwrap();
            let operation = request(&mut receiver, "tools.execute").await;
            assert_eq!(operation.params["context"]["toolUseId"], "2");
            assert_eq!(operation.params["input"]["value"], value);
            quiet(&mut receiver).await;
            let failed = event == "PostToolUseFailure";
            operation.reply.send(Ok(json!({"content":"2", "isError":failed}))).unwrap();
            if event != "PreToolUse" {
                let hook = request(&mut receiver, "hooks.call").await;
                assert_eq!(hook.params["callbackId"], "matched");
                assert_eq!(hook.params["input"]["hook_event_name"], event);
                quiet(&mut receiver).await;
                finish_hook(&mut receiver, hook, json!({"updatedMCPToolOutput":"replaced"})).await;
            }
            complete(start(&mut receiver, "3").await);
            let results = scheduler.finish().await.unwrap();
            assert_eq!(results.iter().map(|r| r["toolUseId"].as_str().unwrap()).collect::<Vec<_>>(), ["0", "1", "2", "3"]);
            assert_eq!(results[2]["isError"], failed);
            if event == "PostToolUse" {
                assert_eq!(results[2]["content"], "replaced");
            }
        }
    }
    struct FailingProgress {
        failed: tokio::sync::Notify,
    }
    #[async_trait::async_trait]
    impl crate::bridge::EventSink for FailingProgress {
        async fn emit(&self, event: Value) -> Result<()> {
            if event["tool_use_id"] == "0" && event.get("elapsed_time_seconds").is_some() {
                self.failed.notify_one();
                return Err(Error::new("FIRST_FAILURE", "Progress delivery failed"));
            }
            Ok(())
        }
    }
    #[tokio::test]
    async fn first_failure_cancels_active_sibling_and_discards_queued_work() {
        let (mut execution, mut receiver, _) = fixture(json!({"env":{"HALO_MAX_TOOL_CONCURRENCY":"2"}}));
        let events = Arc::new(FailingProgress { failed: tokio::sync::Notify::new() });
        Arc::get_mut(&mut execution).unwrap().events = events.clone();
        let scheduler = ToolScheduler::new(execution.clone());
        scheduler.enqueue(call("0", "Safe"), None, false).unwrap();
        let first = start(&mut receiver, "0").await;
        scheduler.enqueue(call("1", "Safe"), None, false).unwrap();
        let sibling = start(&mut receiver, "1").await;
        scheduler.enqueue(call("2", "Exclusive"), None, false).unwrap();
        complete(first);
        events.failed.notified().await;
        let failure = scheduler.finish().await.unwrap_err();
        assert_eq!(failure.code, "FIRST_FAILURE");
        assert!(execution.cancellation.is_cancelled());
        assert_eq!(execution.completed.lock().unwrap()["0"]["content"], "0");
        assert!(!execution.completed.lock().unwrap().contains_key("1"));
        assert!(sibling.reply.send(Ok(json!({"content":"late","isError":false}))).is_err());
        assert!(receiver.try_recv().is_err());
    }
    #[tokio::test]
    async fn unknown_tool_is_rejected_without_host_execution() {
        let (execution, mut receiver, _) = fixture(json!({}));
        let scheduler = ToolScheduler::new(execution);
        scheduler.enqueue(call("0", "Missing"), None, false).unwrap();
        let results = scheduler.finish().await.unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0]["isError"], true);
        assert!(receiver.try_recv().is_err());
    }
}
