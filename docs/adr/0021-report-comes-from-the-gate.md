# 报告由复核步产出，payload v2 只读

两件事实放在一起说，因为它们是同一个决定的两面：**报告不是 synthesize 写的，是复核步写的**；而两个步之间那份草稿按 schema 2 落盘，这个版本**只读**——没有原地升级，没有原地重判。

## 谁产出报告

`synthesize` 产出的是 `ClaimDraftReport`：分节的 claims（每条一句 + 它引用的块行号）、`shown`（每个块行号原本是谁）、以及元数据（轮次、来源、降级原因、usage、`cost_usd`、`pricingVersion`、`model`）。它是**输入**。

`support-gate`（`REPORT_STEP_KIND`，S3 起的独立 Step）产出 `Report`：新增 `citations` 参考表、`unsupported` 剔除清单、`stats` 三指标，并在元数据里补 `gateVersion`。它是**产物**。读面只认后者——`latestPublishedReport` 遍历的是 `kind === "support-gate"` 且 `succeeded` 的步，`msa run report` 与 `GET /runs/:id/report` 读的是同一个产物；草稿不是报告，把草稿当报告读会把块行号当成引用编号发布出去（`publishedReportOf` 专门拒掉这种形状）。

为什么值得一个独立 Step 而不是 synthesize 里的一个函数：它有**自己的输入身份**（草稿 + 规则版本）、自己的终态与自己的失败码（`E_NO_SUPPORTED_CLAIM` 是它独有的），还可能是**两个**（回补之后 `support-gate-r{n}` 与第一份并列，ADR-0022）。塞进 synthesize，这些都会变成「某个步的第几段代码」。

## payload v2 只读

`STEP_OUTPUT_SCHEMA_VERSION = 2`。落盘的行带着自己写下时的版本，`currentPayload` 是唯一有权说「本 build 读不了它」的地方：版本不等就 `E_STORE_SCHEMA_TOO_NEW`，不做形状嗅探。

- **不原地升级。** v1 的 synthesize 产物是一段 prose，没有 claims。把 prose 读成 claims 等于评判一个没人写过的形状；把它改写成 v2 等于让本 build 编辑别人的历史。
- **旧 run 不重判。** S3 之前完成的 Run 没有 gate 步，读面因此答「这个 Run 没有本 build 出版过的报告」，不补判、不重跑、不从草稿里现造一份；S3 之前中途停下的 Run 若被续跑，gate 步读草稿时会拿到那个版本错误而不是一份编出来的判决。这两种情况的答案都是「这份日志写在本 build 的规则之前」，不是「报告丢了」。
- **写过的报告是事实。** 同一身份（同草稿、同 `gateVersion`）再问一次，答已存的那份、不重算也不重写；不同身份问同一个步名，是冲突而不是覆盖。

## gate 版本只作用于新 run

`GATE_VERSION` 进两处：report 的元数据（读者需要知道这份报告是哪套规则下的产物），以及 gate 步的 `inputHash`（系统需要知道两次判定是不是同一次）。因此：

- 抬版本**不影响**已出版的报告：它们是旧规则下的既成事实，续跑读到就照读。
- 抬版本**会**让「同一个 run 用新规则再判一次」变成 `E_STORE_CONFLICT`（`reason: "gate_input_changed"`），而不是一次原地重判。想用新规则得到报告，办法是新的 run——这也正是「报告是事实」的实际含义。
- 判据变了但版本没抬，是这份 ADR 唯一防不住的事，所以它写在 ADR-0020 的 Consequences 里：改四码语义与抬版本是同一件事。

## Consequences

- 两个产物、两个主人：草稿归 synthesize，报告归 gate。任何一方想读另一方的形状，都得走 `claimDraftOf` / `publishedReportOf` 这两个唯一读者。
- 读面永不写：`report.json` 与 Markdown 都是读时生成的字节，不落库、不升级旧行。
- 没有「重判」命令，也不该有：重判 = 新的 run，否则「报告是事实」就成了一句口号。
- schema 版本与 gate 版本是两件事，别合并：前者管「这段字节能不能被本 build 读」，后者管「这份报告是按哪套判据产出的」。升 schema 是兼容性问题，升 gate 是语义问题。
