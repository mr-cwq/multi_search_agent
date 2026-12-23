# 子查询由 Plan 产出，确定性 rewriter 降为退化路径

`retrieve` 的入参从「一个问题」变成「一个问题 + 一组子查询」；子查询由 Plan Step（LLM）产出。S1 的 `QueryRewriter` 端口不删，但它在 S2 里的角色变成**退化路径**：Plan 用尽重试后仍拿不到合法 schema，就退回确定性改写，并把 Run 标记 `degraded`。

这是把 S1 那句「LLM 改写移到 S2——预算、重试、schema 修复都在那里」执行到底。如果 S2 不接手，那半句话就永远停在计划里；如果 S2 接手时把确定性实现删掉，那「没有 key 也能跑通管线」这条 S1 已建立的性质会在 S2 之后失效——而它正是 `gate:s1` 零密钥的前提。

保留退化路径的代价是两条代码路径都要测。收益是：一次 LLM 故障不会让整条管线不可用，只会让报告变差并记一笔降级。这也是 `degraded` 这个终态存在的意义。

## Consequences

- `search.json` 的 cassette 记的是「实际发出的查询」，Plan 接上之后录制内容会变——这是一张独立的迁移票，不和 Plan 实现混在一起。
- 退化路径是**可观测**的：`run.degraded{reason: "plan_degraded"}`，不是日志里一句无声的 fallback。
