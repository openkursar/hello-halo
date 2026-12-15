# Langfuse / OTLP 可观测接入

Halo 可以把每个 AI 回合——提问、回答、工具调用、token 用量——导出到可观测后端。
主路径目标是 **Langfuse**（自建或云端）；第二通道 **OTLP/HTTP** 可对接
LangSmith 及任何兼容 OTLP 的采集器。

> 隐私提示：开启后，对话与工具调用的完整内容——包括其中提到的代码、文件内容和
> 任何机密——都会发送到所配置的第三方服务。设置页在首次开启时会要求确认。

## 设置项

**设置 → 高级 → 可观测性（Langfuse / OTLP）**

| 字段 | 说明 |
|---|---|
| 启用 | 总开关，默认关。仅作用于新的回合。 |
| Base URL | Langfuse 地址（如 `https://cloud.langfuse.com` 或自建实例）或 OTLP 地址（如 `https://api.smith.langchain.com`）。 |
| Public Key | Langfuse `pk-lf-...`；在 OTLP 格式下作为 `Langsmith-Project` 请求头（项目名）发送。 |
| Secret Key | Langfuse `sk-lf-...` 或 LangSmith `lsv2_...`。静态加密存储（`gmcred:v2:`）；对远端输出路径（HTTP）脱敏为 `***`，桌面端按既有凭据惯例以明文回读以便编辑；日志最多显示 public key 前 8 位。 |
| 传输格式 | `Langfuse Ingestion API`（默认）或 `OTLP / HTTP`。 |

**生效范围**：数字人级 > 全局 > 不启用。每个数字人可在自身设置 → 高级中
跟随全局、强制开启或强制停用；连接字段仅全局有效。数字人级开启与全局开关一样会弹出
隐私确认；开关本身也有校验——缺少 Base URL、Secret Key（ingestion 格式还需
Public Key）时会以内联提示拒绝开启，而不是静默跳过每个回合。

## 架构

```
各引擎适配器（已完成归一化）
  → [A] observability/observer.ts        （引擎无关，一个实现管所有引擎）
  → [B] observability/model.ts           （归一化 trace / generation / tool-call）
  → [C] observability/langfuse-exporter.ts  （默认，Langfuse Ingestion API）
        observability/otlp-exporter.ts    （可选第二通道，OTLP/JSON）
```

观测 tap 挂在 `processStream`（聊天 surface 的唯一汇聚点）；automation 运行
以无头方式读取引擎，因此 `apps/runtime/execute.ts` 在自己的读取循环上接同一个
observer，并带上所属应用 id 与 `automation` 渠道。**按设计不存在任何按引擎区分
的上报代码**：新引擎接入时此处零改动——其适配器产出的归一化帧原样流过整个流水线。
引擎原生遥测（如 Claude Code 的 OTEL）只作为未来的可选加速通道，永不作为主路径。

### 归一化模型（[B]）

- **Trace** — 一个用户回合：名称（取回答首行，否则取提问首行）、起止时间、
  输入、输出、会话 id、metadata。
- **Generation** — 一次模型调用：模型名、起止、输出、thinking（引擎暴露才存）、
  用量 `{input, output, total, cacheRead?, cacheCreation?}`。
- **ToolCall** — 一次工具执行，父级指向所属 generation：工具名、入参、结果、
  耗时、是否 error。
- 每条 trace 固定写入 `engine`、`engineVersion`、`appId`、`spaceId`、
  `channel`，并附带 `status`（`ok` / `aborted` / `interrupted` / `quiet`）
  记录回合结束方式。`engine` 字段是后续筛选排障的关键。

缺失信息一律留空、绝不伪造（代码注释写有同样契约）：无 token 用量 → 不传
`usage`（绝不填 0）；无工具入参 → 只传工具名与状态；只给整段输出的引擎 →
整段合成一个 generation。

### 上报可靠性契约（[C]）

来自生产踩坑，已编码并有单测：

- 单请求分片：≤ 40 事件 且 ≤ 400KB——超限会被 Langfuse **静默丢弃**
  （返回成功但不落库）。
- 每个 trace 的 `trace-create` 排在其子节点之前，否则子节点被接受但不挂载。
- 观测 id 全局唯一且内嵌 trace id——`observation-create` 对同 id 是忽略而非
  更新，重试复用同 id 且不会跨 trace 冲突。
- 写后回查：被接受后回读 trace；读不到则留在待重试队列，随下次导出重试
  （最多 3 次后告警丢弃）。OTLP 通道无统一回读 API，2xx 即视为已同步。
- 请求带超时（`AbortSignal.timeout`，10 秒），内存中的待重试队列有上限
  （50 条，超出丢弃最旧并告警）——挂死的端点既不会卡死上报也不会让内存无限增长。
- 单个事件超过 400KB（如巨大的工具输出）会带标记截断而不是直接丢弃——
  否则它会在每次重试都失败并丢失整个 trace。

## 各引擎能力对照

归一化事件流当前在各引擎上携带的信息：

| 信息 | Claude Code | Codex | Halo SDK | DeepSeek (dsh) |
|---|---|---|---|---|
| 消息增量与最终文本 | 有（token 级流） | 有（item 级） | 有 | 有（chunk 流） |
| 工具调用名+入参+结果 | 有 | 有（部分经 synthetic 映射） | 有 | 有 |
| token 用量（入/出/缓存） | 有（含读/写缓存） | 有（读缓存；写缓存恒 0） | 有（含读/写缓存） | 有（读/写缓存） |
| 模型标识 | 有 | 有 | 有 | 有 |
| 原生 OTEL | 有（未用作主路径） | 实验性，未暴露 | 无 | 无 |

新引擎（如 pi）的报表内容取决于其归一化帧携带什么，接入时无需改动上报代码。

## OTLP / LangSmith 说明

- 端点：`POST {baseUrl}/otel/v1/traces`，请求头 `x-api-key: <secretKey>` 与
  `Langsmith-Project: <publicKey 或 "default">`，正文为 OTLP/JSON。
- 项目按请求头名称自动创建（首次上报时）。
- 已在 LangSmith 实测（2026-12）：首次投递返回 200；完全相同的内容重投返回
  **409**（"duplicate run create"）——这是接入层确认 trace 已入库的最强
  机器可读证据。注意：当前 LangSmith 的 OTLP 上报不通过经典的
  `GET /api/v1/runs` REST API 暴露——可视化确认请在 LangSmith UI 查看
  （项目 → Traces）。
- 实时冒烟测试见
  `tests/unit/services/agent/observability/langsmith-live.test.ts`，仅当
  `OBSERVABILITY_LIVE=1` 时运行；凭据只从环境变量读取。

## 什么数据会离开 Halo（实例）

以 Claude Code 上的一个用户回合「fix the flaky login test」为例，Ingestion
API 会收到 1 条 trace、2 条 generation 和 1 条 tool span（数字为合成示例）：

| 对象 | 发送的字段 | 示例 |
|---|---|---|
| trace | 名称、起止时间、**提问全文**、**回答全文**、会话 id、metadata | input `fix the flaky login test`，output `Fixed — the session fixture was sharing state…`，metadata `{engine: 'anthropic', status: 'ok', spaceId: '…'}` |
| generation ×2 | 模型、起止、该次调用的回答文本、thinking（引擎暴露时）、用量 | 第 1 次：`claude-x`，`{input: 6400, output: 210, cache_creation: 5100}`；第 2 次：`{input: 9100, output: 480, cache_read: 5100, cache_creation: 1050}` |
| tool span | 名称、起止、**工具入参 JSON**、**结果文本**、错误标记 | `Bash`，input `{command: "npm test -- login"}`，output `3 passed` |

因此**开关开启时，提问、回答与工具内容今天必然离开 Halo**——目前没有
「只发用量」模式。该模式容易补（一个脱敏设置：丢弃 input/output 字段，
保留用量 + 时间 + 模型 + 工具名/状态），但尚未实现。

### 与 Halo 自身用量遥测的关系

现有的 `llm.invocation` 分析事件与本地 token 用量展示读取同一套归一化
帧，但是两条独立管线、各自独立目的地：开启可观测性不会改变它们，
Halo 内部也不会重复上报。以上面的回合为例：两条路径都记 **2 次模型
调用**——生成前失败的 API 请求（如 429）在任何地方都不消耗 token，
两条路径都不记为 generation；重试成功则是计费调用，两条路径各记 1 次。
唯一的差异：`llm.invocation` 只带输入/输出 token，而可观测性的
generation 还带 cache_read/cache_creation——两者本源于同一组每调用用量
帧，未来重构可以让两边共用一份归一化用量记录。

## 排障

- **401（Langfuse ingestion）**：几乎都是把**组织级** API key 当成了项目级
  key 使用。请使用项目级 key（pk-lf-... / sk-lf-...），在 Langfuse →
  Project → Settings → API Keys 创建。
- **接口接受但查不到数据**：检查 40 事件 / 400KB 限制（已自动分片）与写后
  回查路径（日志中 `[Observability] ... not synced` 表示下轮重试）。
- **完全没有上报**：开关按回合解析——数字人级 > 全局 > 不启用；缺少
  baseUrl/secret 时降级为关闭并告警，绝不影响回合本身。查看日志中的
  `[Observability]` 行。

## 回滚

关闭开关即可（全局或数字人级），无需重建会话、不改动引擎协议——禁用时
observer 是零开销空实现。如需完全移除，回退本 PR；唯一持久化状态是
`observability` 配置段与数字人覆盖项，没有代码后它们自然失效。
