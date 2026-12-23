# 用量与重试进事件日志，状态机只加一条 `failed → pending`

`step.status` 保持「只管状态迁移」的单一职责，失败细节与用量交给两个新事件：`step.ended {stepId, outcome, code?, attempts, usage?, outputHash?, pricingVersion?}` 与 `step.retried {stepId, attempt, retryClass, delayMs, cause}`。`RunEventPayload` 从四种变成八种（另加 `run.degraded` 与 `run.heartbeat`）。

两个细节在实现时被钉死，因为它们是这条 ADR 的下游（调度器、报告、指标）都会依赖的约定：

1. **`step.ended` 自己完成终态迁移**，不是「`step.status failed` + `step.ended failed`」。一次尝试结束是**一个**事实：站在哪里和花了多少必须同生同灭，否则中途崩溃会留下「失败了但没记花费」的日志，预算台账会少记一笔——错在钱上，比错在噪音上严重。`step.status` 因此只管 `pending → running` 与 `pending → skipped`。副作用是「一次尝试只能结束一次」由迁移表强制：连写两条 `step.ended` 是 `E_STORE_CONFLICT`。
2. **`step.retried` 是所有 payload 里唯一能回退状态的事件**，它把 Step 落到 `pending` 并把 `attempts` 顶到下一次尝试的编号；`attempt` 必须恰好等于 `attempts + 1`，日志因此无法悄悄吞掉一次尝试。

代价是 `STEP_TRANSITIONS` 必须多一条边：`failed → pending`。**这是整个状态机唯一为 S2 破的例**，因为重试在语义上就是「这一次尝试失败，Step 回到待跑」。不这么做的替代方案是把 `failed` 当终态、重试时新开一个 Step——那样同一个逻辑步骤会在日志里变成 N 个 Step，`resume` 的 `input_hash` 短路和「这个 Step 花了多少」都会碎在多个 id 上。

`usage` 为什么不进指标而是进事件：指标是聚合的、有损的（重启即丢），而「这次 Run 为何花了 0.27 美元」必须能从一个持久、有序、可复盘的地方读出来——那就是日志。指标从事件派生，反过来不行。

`run.degraded` 同理：Degrade 是 Run 的一个事实（哪一轮、为什么、省下多少），不是一个计数器。

## Consequences

- `projectEvent` 是唯一判官，两个 store 都要接受同一条 `failed → pending`。
- 事件体积随 usage 增长，但一条 Run 的 `step.ended` 数量是「步数 × 尝试次数」，个位数到几十，不是流。
- `step.status` 的 `attempts` 字段保留：它让「这条 `running` 是第几次尝试」不必回扫日志就能读。
- `run.heartbeat` 的 `at` 必须等于事件自己的 `at`：一条事实一个时钟，否则「这个 worker 还活着吗」会有两个答案。
- 花费不落任何表、不进任何计数器：`usageOf(events)` 是一次折叠，报告与指标都用它，日志因此不可能被第二份数字反驳。

