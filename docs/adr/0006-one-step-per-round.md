# 一个 Round 一个 Step，fan-out 留在 Step 内部

Step 的粒度定为一轮检索（`kind: "retrieve"`），而不是把 search / fetch / extract 拆成三个 Step。

理由是 Step 的输出是**单一**且 hash 化的：`Step` 契约里 `inputHash` 是链条的接头，`step.ended` 只承载一个结果。拆三层意味着中途失败时「已抓 6 页」这一半成品要跨 Step 传递，而「部分输出」这个概念会立刻要求调度器知道「什么样的部分输出可以接着用」——那是检查点语义，是票面明确拒绝的第五件事。`retrieve` 在 S1 已经是一个事务性单元（`Retrieval` 就是它的结果），重跑它靠 `documents` 的 `url_hash` 唯一约束保持幂等：重复抓取只花请求，不落重复证据。

代价是归因粗一档：Step 耗时与用量都是「一整轮」的。要细到抓取单页，S1 的指标族（`msa_fetch_bytes`、`msa_source_hit/fail`）已经在回答了，不需要 Step 再来一遍。

## Considered Options

- **按 kind 拆三层 Step**：归因最细，续跑最省，但要求部分输出可续，等于给调度器加检查点。
- **一个 Run 一个 Step**：续跑粒度太粗，一轮 8 页抓 7 页失败要全部重来，票面要求的「跳过已完成 Step 不重复计费」也无处安放。

## Consequences

**S2-06 修正**：本 ADR 原先写「`STEP_KINDS` 里那三个 kind 保留，但 S2 不派发」，实现时改为直接删掉。保留一个永远不派发的 kind，等于在状态机里留一个洞：`stepIdOf` 会接受它、`step.ended` 会接受它、`isStepKind` 会说它是合法值，而没有任何 worker 会去续跑这样一个 Step——它只能被误写出来，读日志的人却以为它有意义。删掉是安全的：全仓没有任何代码写过这三个 kind，事件日志里也没有一条带它们的记录，所以不需要迁移。真要拆腿时，加回 kind 是一行改动，而那时「部分输出可续」必须先有答案。
