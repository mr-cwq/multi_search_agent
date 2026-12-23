# 终态是一次判定，`degraded` 也是成功

Run 走到最后一步之后，由 `outcomeOf(run, steps, events)` 一次算出终态并写一条 `run.status`。四行表：有报告且无降级 → `succeeded`；有报告但有降级 → `degraded`；没有报告 → `failed`；收到取消 → `cancelled`。

把它做成一个纯函数，是因为终态是「这个 Run 值不值得信任」的唯一答案，而一个散在调度器分支里的终态会随着分支增长而长出矛盾（某处忘了记降级，某处把降级当失败）。纯函数还让它可以被单测直接压测边界，而不是靠跑整条管线才能碰到。

`degraded` 的退出码是 **0**。它意味着「交付物存在，但有一处已知的收缩」——报告元数据里写着哪一处。把它当失败，会让 CI 里「预算紧张时降级完成」变成红，等于逼人放宽预算而不是看降级原因。真正的失败是没有报告。

「单 Source 全挂」在 S2 的实际含义是「某一轮 retrieve 全挂」：那一轮记 `skipped` + `run.degraded{reason: "round_failed"}`，继续下一轮；每一轮都全挂 → 没有证据 → synthesize 拒绝执行 → `failed`（`E_NO_EVIDENCE`，semantic / 不重试 / exit 1）。

## Consequences

- `cancelled` 优先于一切：一旦落库，后续任何终态写入都会被状态机拒绝（`E_STORE_CONFLICT`），调用方以已落库的状态为准。
- 退出码表因此是：0（`succeeded` / `degraded`）、1（`failed`）、2（输入非法）、3（硬预算）、4（取消）、5（策略拒绝）。
