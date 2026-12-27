# Langfuse / OTLP 可观测接入

Halo 可以把每个 AI 回合——提问、回答、工具调用、token 用量——导出到可观测后端。
导出目标有三个：**Langfuse v4**（OTLP，默认）、**通用 OTLP/HTTP 采集器**、
**LangSmith**；任意时刻只生效一个目标（设置选择的是目的地，不是并行通道）。
旧的 Langfuse v3 JSON ingestion API 已于 2026 年 11 月被上游废弃，未实现。

> 隐私提示：开启后，对话与工具调用的完整内容——包括其中提到的代码、文件内容和
> 任何机密——都会发送到所配置的第三方服务。设置页在每次开启时都会要求确认；
> 目前没有「只发用量」模式。

## 设置项

**设置 → 高级 → 可观测性（Langfuse / OTLP）**

| 字段 | 说明 |
|---|---|
| 启用 | 总开关，默认关。仅作用于新的回合。 |
| Base URL | Langfuse 地址（如 `https://cloud.langfuse.com` 或自建实例）、OTLP 采集器地址，或 LangSmith 地址。非 loopback 的纯 `http://` 会被拒绝。 |
| Public Key | Langfuse `pk-lf-...`；在 LangSmith 目标下作为项目名发送。 |
| Secret Key | Langfuse `sk-lf-...` 或 LangSmith `lsv2_...`；通用 OTLP 目标无需填写（采集器可以不启用认证）。`credentialAtRestSafe` 开启时静态加密存储（`gmcred:v2:`）；对远端输出路径（HTTP）脱敏为 `***`，桌面端按既有凭据惯例以明文回读以便编辑；日志最多显示 public key 前 8 位。 |
| 导出目标 | `Langfuse`（v4 OTLP，默认）、`Generic OTLP / HTTP collector`、`LangSmith`。 |

**生效范围**：数字人级 > 全局 > 不启用。每个数字人可在自身设置 → 高级中
跟随全局、强制开启或强制停用；连接字段仅全局有效。数字人级开启与全局开关一样
在每次开启时弹出隐私确认（刻意不做持久化确认——每次 关→开 都重新确认）。
开关与保存均有校验——缺少 Base URL、Secret Key（Langfuse 目标还需 Public Key；
非 loopback 拒绝纯 `http://`）会以内联提示拒绝，而不是静默跳过每个回合。

## 架构

```
各引擎适配器（已完成归一化）
  → observability/observer.ts      （引擎无关，一个实现管所有引擎）
  → observability/model.ts         （归一化 trace / generation / tool-call）
  → observability/exporter.ts      （工厂；任意时刻一个目标）
      ├─ langfuse-exporter.ts      （Langfuse v4 OTLP）
      ├─ otlp-exporter.ts          （通用 OTLP/HTTP；或 LangSmith 变体）
      └─ queued-exporter.ts        （共享的有界重试队列）
```

观测 tap 挂在 `processStream`（聊天 surface 的唯一汇聚点）；automation 运行
以无头方式读取引擎，因此 `apps/runtime/execute.ts` 在自己的读取循环上接同一个
observer，并带上所属应用 id 与 `automation` 渠道。**按设计不存在任何按引擎区分
的上报代码**：新引擎接入时此处零改动——其适配器产出的归一化帧原样流过整个流水线。
引擎原生遥测（如 Claude Code 的 OTEL）只作为未来的可选加速通道，永不作为主路径。

### 归一化模型

- **Trace** — 一个用户回合：名称（取回答首行，否则取提问首行）、起止时间、
  输入、输出、会话 id、metadata。
- **Generation** — 一次模型调用：模型名、起止、输出、thinking（引擎暴露才存）、
  用量 `{input, output, total, cacheRead?, cacheCreation?}`。
- **ToolCall** — 一次工具执行，父级指向所属 generation：工具名、入参、结果、
  耗时、是否 error。
- 每条 trace 必带 `engine` 与 `spaceId`，并附 `status`（`ok` / `aborted` /
  `interrupted` / `quiet`）记录回合结束方式；`engineVersion`、`appId`、`channel`
  在可知时写入。`engine` 字段是后续筛选排障的关键。

缺失信息一律留空、绝不伪造（代码注释写有同样契约）：无 token 用量 → 不传
`usage`（绝不填 0）；无工具入参 → 只传工具名与状态；只给整段输出的引擎 →
整段合成一个 generation。

### 投递契约

- 每回合一个 OTLP trace；POST 返回 2xx 即视为「已接受」。任何目的地都没有
  可靠的即时回读（v4 摄入是异步的），因此不做回读——写后立即读会 404 把
  已接受的 trace 误判为失败。
- 失败随后续导出重试，累计最多 3 次尝试后告警丢弃；关闭开关或更改目的地会丢弃
  待发送队列——已离开的目的地不会继续收到全内容 trace。内存中的待重试队列有双重
  上限（最多 50 条 且 保留字节 ≤64MB）；在途条目永不被逐出，无法在途后容纳的新到
  trace 会被告警丢弃；单条目超出整个预算时独占准入、按次计数。
- 请求带超时（`AbortSignal.timeout`，10 秒），挂死的端点不会卡死上报。
- 单回合超出 4MB 请求上限时，超大的字符串属性带标记截断而不是丢失整个回合。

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

## 导出目标

- **Langfuse v4（默认）**：`POST {baseUrl}/api/public/otel/v1/traces`，
  请求头 `x-langfuse-ingestion-version: 4`；`Authorization: Basic base64(publicKey:secretKey)`
  （由密钥对推导项目）或仅有 secret key 时 `Bearer <secretKey>`。generation span
  携带 v4 识别 generation 的 `gen_ai.*` 核心属性；缓存明细走 `usage.cache_read` / `usage.cache_creation`（与 `usage.input/output/total` 并列）。
- **通用 OTLP / HTTP**：`POST {baseUrl}/v1/traces`，无厂商请求头——任意
  OTLP/HTTP 采集器。
- **LangSmith**：`POST {baseUrl}/otel/v1/traces`，请求头 `x-api-key: <secretKey>`
  与 `Langsmith-Project: <publicKey 或 "default">`。已实测（2026-12）：首次投递
  返回 200，完全相同内容重投返回 **409**——这是接入层确认 trace 已入库的最强
  机器可读证据。注意：当前 LangSmith 的 OTLP 上报不通过经典的 runs REST API
  暴露——可视化确认请在 LangSmith UI 查看（项目 → Traces）。
- 实时冒烟测试见
  `tests/unit/services/agent/observability/langfuse-live.test.ts` 与
  `langsmith-live.test.ts`，仅当 `OBSERVABILITY_LIVE=1` 时运行；凭据只从环境变量读取。

## 什么数据会离开 Halo（实例）

以 Claude Code 上的一个用户回合「fix the flaky login test」为例，Langfuse 会收到
1 条 trace、2 条 generation 和 1 条 tool span（数字为合成示例）：

| 对象 | 发送的字段 | 示例 |
|---|---|---|
| trace | 名称、起止时间、**提问全文**、**回答全文**、会话 id、metadata | input `fix the flaky login test`，output `Fixed — the session fixture was sharing state…`，metadata `{engine: 'anthropic', status: 'ok', spaceId: '…'}` |
| generation ×2 | 模型、起止、该次调用的回答文本、thinking（引擎暴露时）、用量 | 第 1 次：`claude-x`，`{input: 6400, output: 210, cache_creation: 5100}`；第 2 次：`{input: 9100, output: 480, cache_read: 5100, cache_creation: 1050}` |
| tool span | 名称、起止、**工具入参 JSON**、**结果文本**、错误标记 | `Bash`，input `{command: "npm test -- login"}`，output `3 passed` |

因此**开关开启时，回答与工具内容必然离开 Halo；提问在事件流暴露它时一并离开**
（`trace.input` 仅在帧中带有 user 文本块或调用方提供 `messageContent` 时填写：
常驻 consumer 会话不传 `messageContent`，而 Codex 适配器刻意丢弃 `userMessage`
回显，因此 Codex consumer 路径的 trace 不带 `input`——绝不回填历史聊天来伪造
提问回显，也不会把上一回合的提问重复塞进下一回合）。目前没有「只发用量」模式。该模式容易补（一个脱敏设置：丢弃 input/output 字段，保留
用量 + 时间 + 模型 + 工具名/状态），但尚未实现。

### 与 Halo 自身用量遥测的关系

现有的 `llm.invocation` 分析事件与本地 token 用量展示读取同一套归一化帧，
但是两条独立管线、各自独立目的地：开启可观测性不会改变它们，Halo 内部也不会
重复上报。以上面的回合为例：两条路径都记 **2 次模型调用**——生成前失败的
API 请求（如 429）在任何地方都不消耗 token，两条路径都不记为 generation；
重试成功则是计费调用，两条路径各记 1 次。

该对照仅针对上述 Claude Code 实例：两条路径在其他地方也有差异——
`model-call-telemetry` 会计入子代理调用、按 assistant 消息 id 区分调用，
而可观测 observer 排除子代理帧、把按块信封的 id 折叠进进行中的调用；
生成前失败的重试两边都不计。两者本源于流处理器里同一组每调用用量帧，
未来重构可以让两边共用一份归一化用量记录；上游的 `model-call-telemetry`
模块正是分析侧的这一收敛。

## 排障

- **401（Langfuse）**：几乎都是把**组织级** API key 当成了项目级 key 使用。
  请使用项目级 key（pk-lf-... / sk-lf-...），在 Langfuse → Project →
  Settings → API Keys 创建。
- **完全没有上报**：开关按回合解析——数字人级 > 全局 > 不启用；缺少
  baseUrl/secret 时降级为关闭并告警，绝不影响回合本身。查看日志中的
  `[Observability]` 行。
- **目标不可达/超时**：请求 10 秒超时；累计最多 3 次尝试后告警丢弃；队列上限 50 条 + 64MB 保留字节。

## 回滚

关闭开关即可（全局或数字人级），无需重建会话、不改动引擎协议——禁用时
observer 是零开销空实现。回退 PR 后唯一残留是 `observability` 配置段与
数字人覆盖项，没有代码后自然失效。
