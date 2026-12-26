# Multi Search Agent

一次研究任务从提问到带引用报告的领域语言。工程阶段与流水线节点在此严格区分，避免同一个词承担两种含义。

## 任务与流程

**Run**:
一次完整的研究任务，从收到提问到产出报告为止，是成本、耗时、状态与失败的最小归属单位。
_Avoid_: Job, Task, Query, Session

**Run Event**:
Run 日志里的一条不可变事实（创建、状态迁移、Step 生命周期、自报账本），带按 Run 稠密的序号。Run 的当前状态是这些事件折叠出的投影，不是与日志并列的另一份记录。
_Avoid_: Log entry, Audit row, Message

**Run Ledger**:
一次 Run 在结束前对自己指标的一份快照，作为 `run.metrics` 事件写进它的日志（ADR-0023）。它只带无量纲之外的、只有当时活着的进程才看得见的数（今天只有墙钟时长），其余家族由读面从日志数出；一份，且只一份——`RunSnapshot.metricsReported` 是「报过账」的折叠结果，第二份被折叠拒绝。
_Avoid_: Metrics row, Sample table, Telemetry dump

**Stage**:
版本内的一个工程阶段，以一组可验收的质量属性为界，出口处有闸门。
_Avoid_: Phase, Milestone, Sprint

**Gate**:
一个 Stage 的出口，是一条命令，也是该 Stage 验收标准的唯一定义。闸门由 `scripts/gate-steps.json` 声明（`extends` 继承上一道、`insertBefore` 定插入位置、`requires` 声明必需的环境变量），`scripts/gate.mjs <gate>` 展开成按序步骤逐条执行。缺少 `requires` 里的变量时闸门在第一步之前以退出码 2 结束并指名缺什么——不跳过、不报绿。`gate:s1` 是无密钥的（eval 全靠 Cassette 回放），`gate:s2` 是 S1 再加 `run` 与 `report` 两步，`gate:s3` 是 S2 再加 `claims` 一步，`gate:s4` 是 S3 再加 `metrics`、`inspect`、`resilience`、`configswap`、`load`、`secrets` 六步（都在 `audit` 之前），`gate:s5` 是 S4 再加 `web:build`、`web:contract`、`web:unit` 三步（同样都在 `audit` 之前，且排在后端十六步之后），`gate:s6` 是 S5 再加 `web:xss`、`web:a11y` 两步，`gate:s7` 是 S6 再加 `web:e2e` 一步（真浏览器、夹具库、只连 `127.0.0.1`），二十二步；`gate:s1:live` 与 `gate:s2:live` 需要 key 且走真网络，`gate:s3` 起（含 `gate:s7`）都没有 live 兄弟。
_Avoid_: Pipeline, Check, Script, Test suite

**Live**:
相对 Replay 的运行形态：真实 DNS、robots.txt、限速与 socket，真实的检索源与页面。Live 只能断言阈值与两次运行的重合率，不能断言与录制一致——网页会变，那不是回归。
_Avoid_: Real, Prod, Online

**Step**:
Run 流水线中的一个执行节点，有明确输入、输出与失败语义。
_Avoid_: Stage, Node, Phase

**Retrieval Round**:
一次完整的"检索 → 抓取 → 抽取"循环；Run 包含一到多轮，第二轮由证据是否充足触发。S1 里一轮就是 `retrieve(question, deps)` 的一次调用，产出 `Retrieval`（documents / evidence / skips）。S2 起一轮是 `retrieve(question, queries, deps)`：`queries` 非空时按序原样检索、不碰 rewriter，为空或省略时才退回确定性改写（见 ADR-0011）。
_Avoid_: Iteration, Loop, Pass

**Query Rewrite**:
把一个研究问题展开成若干子查询的一步确定性变换，产出用于检索的查询串；它本身不是证据。S2 起它是退化路径：子查询本应由 Plan 产出，只有 Plan 拿不到合法 schema 时它才顶上，并记一条 `run.degraded`。
_Avoid_: Expansion, Paraphrase, Reformulation

**Plan**:
Run 的第一个 Step 的产物：若干子查询、一个研究角度（`dimension`）与报告大纲。子查询归 Plan 所有，后续每一轮按序原样检索（ADR-0011）。角度必须是 `QUERY_ANGLES` 里的一个词——与确定性 rewriter 的模板共用同一处常量，模型不能发明一种检索方从没听过的研究方向。边界比 rewriter 宽（3–8 条子查询、2–5 节大纲）；越界属于 schema 失败。
_Avoid_: Outline, Strategy, Research plan, Reformulation

**Plan Repair**:
Plan 的 schema 失败后的唯一一次补救：把模型的原话作为 assistant 消息放回去，再把拒绝理由作为一条新消息问一遍。第二次仍不合 schema 就退回确定性 rewriter，并记 `run.degraded{reason: "plan_degraded"}`——两次都被拒的那半小时也是花了钱的，`spent` 里两次都在。传输类失败（限流、超时）不走这条路，那是调度器的重试。
_Avoid_: Retry, Fallback, Fix

**Degrade**:
触及 Budget 上限时的确定性收缩策略，表现为减少轮次或检索源，而不是中断 Run。收缩有固定顺序：先不再开新轮，再把末轮子查询减半，`synthesize` 永不砍（没有它 Run 就没有产物）。每一次收缩记一条 `run.degraded` 事件，报告元数据从事件读它。
_Avoid_: Fallback, Throttle, Kill switch

**Attempt**:
一个 Step 的一次执行尝试。重试产生新的 Attempt，Step 本身不变；Step 的终态是 `succeeded` 或 `skipped`，`failed` 只意味着「这一次尝试失败」。
_Avoid_: Try, Retry, Run, Execution

**Retry Class**:
由错误码的 `category` 分出的重试档位：transport 指数退避 2 次、semantic 修复重试 1 次、policy / budget / cancel 不重试。表在 `contracts/errors.ts`，不在调度器里另写一份。
_Avoid_: Retry policy, Backoff strategy, Error level

**Resume**:
从既有事件日志继续一次 Run，分两步且顺序固定：先修日志，再驱动同一条流水线（ADR-0017）。短路的判据是「事件 + 产物都在」——`step.ended` 说它成功，`step_outputs` 里还得真有那一行，只有事件没有产物时不信它。Step 级 at-least-once——重跑可能重复抓取，但不会重复落 Evidence，也不会重复计费；被短路的 Step 不产生任何新事件。
重跑不是「再调一次」就够：`pending` 可以直接跑（`step.retried` 已经把这一次尝试算好）；`running` 说明日志里还有一个失去主人的尝试，resume 必须先以 `step.ended{failed}` 收掉它、再 `step.retried` 回到 `pending`，才能重跑——Step 自己不会接管 in-flight 的轮次（否则两个 worker 会同时抓、同时计费、同时写产物）。`failed` 但还没有 `step.retried` 的 Step 同样不会被跑：重试是策略的决定，不是执行的副产品。
能不能续，由「日志有多久没动」判定：最后一条事实（任何事件，心跳也算）距今不足 `staleAfterMs`（30 秒）就答 `E_STORE_BUSY`，因为那可能还有进程在写；`queued` 的 Run 从未有过主人，不做这条判定。终态的 Run 以已有判定作答，一个字都不写。
_Avoid_: Restart, Replay, Continue

**Reopen**:
`succeeded` / `skipped` 的 Step 其产物不在侧表里时，把它开回 `pending` 的那个事件（`step.reopened`，带 `cause` 与下一尝试号）。与 Retry 不同：重试说「这次调用失败了」，重开说「这次调用成功了，它产出的东西没了」——两种事实分开记，才能把「存储丢过多少次产物」数出来。它只在 `succeeded|skipped → pending` 这一条边上成立，`step.status` 永远不能回退一个已完成的 Step。
_Avoid_: Rewind, Reset, Re-run

**Heartbeat**:
驱动进程每 5 秒往日志里写一条 `run.heartbeat`，内容是「我还在」。它不是进度，是租约：一个卡在慢站点抓取上的 Step 会长时间不写事件，只有心跳能把「活着但在等」和「进程没了」分开，续跑的 `E_STORE_BUSY` 判定靠的就是这条。
_Avoid_: Keepalive, Ping, Lease

**Step Key**:
一个 Step 的身份，由两样东西构成：`step_id` 是 `kind` 加轮次（`retrieve-r1`；无轮次的 kind 就是 kind 本身），`input_hash` 是把「kind + 上游产物的 hash + 轮次 + 静态参数」规范化后取的 hash——一条 Merkle 链，上游一变下游的身份就跟着变。轮次必须进 hash：同一个 Run 里两轮参数完全一样时，它们是两个 Step，否则第二轮的 `input_hash` 会撞上第一轮而被 `resume` 误判为已完成。反过来，`step_id` 相同而 `input_hash` 不同是错误，不是新的一轮。
_Avoid_: Step id, Cache key, Fingerprint

**Event Stream**:
一次 Run 的日志以 SSE 形式对外读出的流：每一帧的 `id` 就是事件的 `seq`，因此「流顺序 = 落库顺序」是定义而不是巧合，`Last-Event-ID` 即「从这里接着读」，重连既不会重放也不会漏。终态那一帧照常发出、发完就关流——客户端不该从沉默里推断结局。沉默时每 15 秒一条 `: heartbeat` 注释行；客户端不读就断开，不排队。帧**不写 `event:` 行**：浏览器的 `EventSource` 只对无名帧（纯 `data:`）触发 `message`，具名帧只会送到为该名字注册的监听器——页面的监听器就是 `message`，所以具名帧等于一帧也收不到（S7-05 的 e2e 实测到的正是这个）。事件的 `type` 本来就在信封里、由 schema 解析，再多一份 `event:` 只多出一个「新类型要记得注册」的坑。
_Avoid_: Feed, Tail, Live log, Watch endpoint

**Usage**:
一次模型调用报告的 input / output token 与按价目表折算的成本；记在 `step.ended` 事件里，并把当时的价目版本一起记下——单价会变，事件里存当时的价才可重算。
_Avoid_: Tokens, Cost, Billing, Spend

**Draft Report**:
S2 的产物：`sections` 加由它们拼出的 `body`，再加一份元数据（轮次、来源 URL、降级原因、分段 usage、`cost_usd`、`pricingVersion`、`model`）。`sections` 是 S3 逐句核对的锚点；此时还没有溯源闸门，它的每一句都尚未被核对——`Draft` 是实义，不是谦辞。
_Avoid_: Report, Output, Answer, Summary

**Fetch Skip**:
一个没有变成 Evidence 的 URL，带 reason 留下来，且不使 Run 失败。两种来源：策略先拒（SSRF、robots、超预算），或者抓到了却读不下去（404、正文抽不出、与已留页面近似重复）。前者带 error code 便于定位；`over_budget` 与 `near_duplicate` 是运行的决定而非失败，code 为空。`cassette_miss` 只由回放产生：Cassette 里没有这一页。
_Avoid_: Error, Drop, Ignore, Failure

## 执行角色

**Agent**:
能自主决策、可被单独观测与计量、可失败重试的执行单元。0.1.0 中只有编排器满足这个定义。
_Avoid_: Bot, Worker, Subagent

**Tool**:
被动能力：给定结构化输入返回结构化输出，自身不做决策。
_Avoid_: Plugin, Integration, Connector

**Scheduler**:
每个 Run 一个，只做四件事：并行、重试、预算、取消（ADR-0006）。它决定下一步跑不跑——先看预算，再看证据够不够——并且是 `run.degraded` 的唯一写入者与终态的唯一判定者（ADR-0012）。它从不自己记花了多少钱：每次折叠 `step.ended` 得出（ADR-0007），因此崩溃也不会留下与事实不符的总额。
_Avoid_: Orchestrator, Engine, Executor, Workflow

**Step Runner**:
一步怎么发生的实现：按序写 `step.created` / `step.status` / `step.ended`、落产物、答复 outcome 与 attempts，以及它这一步意味着的降级。调度器只认这个接缝，所以整条管线可以在测试里跑完，不需要 socket、模型或任何等待。
_Avoid_: Handler, Job, Task, Worker, Adapter

## 证据与声明

**Source**:
一个对外检索接口，按查询返回候选结果。
_Avoid_: Search engine, Provider, Datasource

**Evidence**:
从某个 Source 结果中抽取出的可寻址片段：属于哪份 Document、来源 URL、片段位置（offset）、发布时间与抓取时间，可被独立复核。
_Avoid_: Snippet, Chunk, Passage, Document

**Search Hit**:
Source 按查询返回的一条候选结果（URL、标题、摘要、可解析的发布时间），尚未抓取，因此还不是 Evidence。
_Avoid_: Result, Link, Item, SearchResult

**Source Policy**:
决定候选如何排序与取舍的规则集合：域名信誉名单与时效权重。它随调用传入，只决定抓什么，不写进 Document 或 Evidence，因此换一份 policy 不改变任何一条已抓到的内容。
_Avoid_: Ranking config, Weights, Booster

**Selection**:
从一批 Search Hit 到本次抓取名单的一步：规范化去重、按 Source Policy 排序、截到预算之内。产出是排序后的候选、可抓取的前缀，以及排到预算之外的 `over_budget` Fetch Skip。
_Avoid_: Ranking, Filtering, Scoring

**Near Duplicate**:
两份 Document 读起来是同一篇文章的判定：正文按**字符** 5-gram 切成窗口，Jaccard 相似度 ≥ 0.8 即算同一篇。按字符而非按词，是因为中文无空格，按词切会把整句压成一个 token，任何两篇中文页面都会「相同」。判定在 Selection 之后、落库之前做，输的那条记 `near_duplicate` Fetch Skip，赢家由排名决定而不是响应快慢。
_Avoid_: Duplicate, Repost, Copy, Clone

**Corroboration**:
「足够读了多少」的判定：至少 8 条 Evidence 且来自至少 3 份 Document。单个页面被反复引用不算佐证。它同时是**轮次判据**——S2 的一轮检索结束后用它决定还要不要再来一轮，阈值来自 `Run.constraints`，不是散在调度器里的常量。
_Avoid_: Coverage, Confidence, Trust score

**Document**:
一次抓取得到的页面正文（规范化文本）。一个 URL 只对应一份 Document，首次抓取即定稿；Evidence 的 quote 与 offset 锚定在它上面，所以它被读回时不必重抓页面。
_Avoid_: Page, HTML, Content, Body

**Ingest**:
把一个抓到的页面变成一份 Document 与若干可引用 Passage 的那一步：抽取正文、合成文本、切块。它不落库，也不发请求。
_Avoid_: Parse, Index, Import

**Untrusted Boundary**:
包裹抓取内容的不可伪造标记对（`<<<UNTRUSTED:<nonce>>>` … `<<<END-UNTRUSTED:<nonce>>>`）。内容中的 `<<<` / `>>>` 先被中和，因此标记在输出里只出现两次；它只作用于喂给模型的内容，不作用于 Evidence。
_Avoid_: Sanitizer, Guardrail, XML tag

**Claim**:
报告中的一条断言，是对研究问题的一个**可判断真假**的表述——一句一句地判，所以「本节讨论排序」不是 Claim。草稿里的 Claim 用**块行号**引用（`[1]`、`[3]`，即当时喂给模型那一段证据块的行号），报告里的 Claim 用**引用编号**（报告自己的参考表，按首次引用的顺序）；两个编号空间不同，互相转换只由 Support Gate 做。一条 Claim 的引用必须**全部**解析成功才保留。
_Avoid_: Statement, Fact, Assertion, Finding

**Citation**:
Claim 到 Evidence 的映射：报告里是一个编号（`n`，首次引用即定号、被多条 Claim 共用），背后是 `evidenceId` / `documentId` / `url` / `offset` / `quote`。一条 Claim 至少给一条 Citation，给的每一条都必须解析成功（「至少一条能解析」不算支撑——给了两条就是说两句都撑着它）。`reachable` 在 S3 恒为 `null`：没人探活，`null` 读作「没问」，不是「问了不通」（ADR-0020）。
_Avoid_: Reference, Footnote, Link

**Unsupported Claim**:
被 Support Gate 剔除的 Claim。剔除非只有一种原因，四个码分两族（ADR-0020）：`no_citation`（一条引用都没给）与 `missing_evidence`（行号不在证据块里，或那个 id 库里从来没有）是模型的错；`offset_mismatch`（行在页在，但库和自己不一致）与 `source_gone`（行还在、页读不出来了）是库的错——后者只记录、不评判断言本身。剔除的 Claim 仍留在报告里，带原文、原因码、它给出的块行号与所在小节，让读者分得清「证据不足」与「检索写坏了」。
_Avoid_: Hallucination, Unverified claim, Low-confidence claim

**Support Gate**:
报告发布前的硬性检查，也是一个**独立的 Step**（`REPORT_STEP_KIND`，S3 起，不是 synthesize 里的一个函数）：读侧表里那份草稿与它自己的 `shown` 清单，逐条解析引用，产出 `Report`（参考表、剔除清单、三指标与按原因的分布）并写下 `gateVersion`。判据与限流：判据变了就抬 Gate Version；已出版的报告是事实，不原地重判——同一 Run 用另一套规则再判是冲突（`E_STORE_CONFLICT`）；全剔除时整步 `E_NO_SUPPORTED_CLAIM` 且不出版；库答不上来（不是「没有这一行」）是这一步 `failed`，不当成剔除。
_Avoid_: Filter, Validator, Fact-check

**Gate Version**:
`GATE_VERSION`：判定规则自身的版本。它进两处——报告的元数据（这份报告是哪套判据下的产物）与复核步的输入身份（两次判定是不是同一次）。因此抬版本只作用于**新的 Run**：旧报告照读，旧 Run 不被重判；「用新规则再判同一个 Run」答冲突而不是覆盖。它和 payload 的 schema 版本是两件事：schema 管「这段字节本 build 读不读得了」，它管「这份报告按哪套判据产出的」（ADR-0021）。
_Avoid_: Schema version, Report version, Ruleset

**Refusal Rate**:
一次判定里被剔除的 Claim 占全部断言（保留的加剔除的）的比例。它是「这份报告比这次阅读薄」的度量，不是质量分：0 剔除与全剔除都是可判定的结果。
_Avoid_: Rejection rate, Error rate, Accuracy

**Recovery Round**:
Refusal Rate 超过 30% 后那次追加的检索与新草稿，**至多一次**。它买的是新证据而不是第二次抽样：第二份草稿的身份里含证据摘要，因此是另一个 Step（`synthesize-r{n}`），与第一份并列而不是覆盖（ADR-0022）。
_Avoid_: Retry, Second attempt, Repair loop

**Published Report**:
读者拿到的那份报告：最新一次**成功**的判定所出版的产物。Run 回补过就有两次判定，`support-gate` 是第一份、`support-gate-r{n}` 是修订，读面因此按「最新成功」取，而不是按固定 Step 名取。
_Avoid_: Final report, Output, Result

## 交付与约束

**Budget**:
单个 Run 的成本上限，来自 `Run.constraints.budgetUsd`，触顶即 Degrade。累计用整数微美元，避开「累加几十次再比大小」的浮点漂移；对外仍报 `cost_usd` 六位小数。
_Avoid_: Quota, Spend limit, Cap

**Run Outcome**:
一次 Run 结束时落在哪个终态，以及为什么。它是**一次判定**（有报告且无降级 → `succeeded`；有报告但有降级 → `degraded`；没有报告 → `failed`；收到取消 → `cancelled`），不是一个散在分支里的副作用；`degraded` 仍是成功，退出码 0。
_Avoid_: Result, Verdict, Conclusion, Final status

**Cancel**:
让一次还在跑的 Run 停下：**先把终态 `cancelled` 写进日志，再 abort 调用方持有的 `AbortSignal`**。顺序就是定义——先 abort 后记录会在两者之间留下一个 `running` 的行，Run 从此看起来永远还活着，`inspect` 分不清它和一个正在干活的 Run。
取消幂等且不覆盖已有判定：第二次 Ctrl-C 读到判定已存在就什么都不写；若报告在操作员伸手的那一瞬间落地，Run 保持 `succeeded`，退出码跟它走。终态写入输给竞态时，竞态本身不是结果——日志里已有判定，就以它为答案。取消是**一种结局**，不是故障：`runPipeline` 答 `status: cancelled` 而不是 `E_CANCELLED`，退出码取自状态表（4）。
_Avoid_: Stop, Kill, Abort（`abort` 只是取消的最后一步，不是它）

**Report**:
Run 的交付物，由 Markdown 正文与结构化 Claim / Citation / Evidence 集合、剔除清单、三指标（保留数、剔除数、引用解析率）与四个原因的分布共同构成，只有通过 Support Gate 才成立。它是**复核步的产物**，不是 synthesize 的：synthesize 交出的是 Draft Report，把草稿当报告读会把块行号当引用编号发布出去。Run 回补过就有两份判定，读面取「最新一次成功的判定」。
_Avoid_: Output, Answer, Summary

**Report JSON**:
`report.json`：已发布 `Report` 对象的序列化（两空格缩进、一个结尾换行），没有第二份形状、没有映射层。`msa run report <id>` 默认印 Markdown、`--json` 印它，`GET /runs/:id/report` 回同一个字符串——读面只读不写，也不升级旧行。还没有报告时答 `E_REPORT_NOT_FOUND`，并且那句话说清这个 Run 走到哪儿了。
_Avoid_: Export, API response, Report file

**Cassette**:
一次 Run 的外部输入留档：每个查询的 provider 响应体，以及每个被接受页面的原始 HTML，按规范化 URL 存放。它只在两个对外端口上记录（搜索传输层与抓取器），因此回放走的是同一条生产代码路径，而不是另写一份。
_Avoid_: Fixture, Mock, Snapshot, Recording

**Replay**:
用 Cassette 代替网络跑一次 `retrieve`：时钟冻结在 `recordedAt`，URL 与页面全部来自留档，不开 socket、不读密钥。回放与录制用同一套抽取器与选择策略，所以它能红在代码上，而不是红在夹具上。
_Avoid_: Mock run, Offline mode, Simulation

**Step Output**:
一个 Step 产出的东西本身（Plan 的查询与大纲、Retrieval、Draft Report），按 `(run_id, step_id)` 存放，带 schema 版本与自己的 hash。事件日志只记它的 hash，不记它的正文——日志回答「发生了什么」，产物回答「算出了什么」。
_Avoid_: Result, Artifact, Payload, Value

**Report Reserve**:
`synthesize` 的专用预算，在 `plan` 之后就从可花费余额里划出，后续轮次不能动用。它让「预算触顶」与「必须交出报告」两件事同时成立；连准备金都放不下的 Run 退化为清单式草稿。实际花超了不打断、不吞掉：差额从可花费余额扣成负数，并记一条 `run.degraded{reason: "budget_overrun"}`。
_Avoid_: Buffer, Slack, Emergency fund

**Micro USD**:
预算与计费的唯一累计单位，1 USD = 1_000_000。价目表按「每 1000 token 多少微美元」写（单价本身是整数），每次结算按分段取整到整微美元；对外只在输出时折算成 `cost_usd` 六位小数，由整数拼字符串生成，不做浮点除法。
_Avoid_: Cents, Fractional dollars, Float money

**Pricing Version**:
结算时随 `step.ended` 一起落库的价目表版本，回答「这笔钱是按哪一版单价算的」。基础版本是 `domain/pricing.ts` 里的常量；配置覆盖单价后版本必须随之变形（`<基础>+ov(模型=输入/输出;…)`），否则旧账无法重算。未登记的模型不给价、按 `E_INPUT_INVALID_VALUE` 拒绝，绝不按 0 计。
_Avoid_: Price tag, Rate, Model version

**Scripted LLM**:
`LlmPort` 的一个一等实现：按脚本顺序返回预先写好的响应，并把消费游标写回脚本文件。它记录的是模型响应而不是网页——与 Cassette 同一思路，因此 `kill` 之后再跑一次，读游标就知道有没有重复计费。
_Avoid_: Mock, Fake, Stub, Dummy

**Regression Set**:
一组固定的研究问题及其验收断言，用于每次改动后判断 Run 成功率是否回退。每题带 `minEvidence`、`minFetchSuccessRate`、`maxAvgPageBytes`，并额外比对「回放产出的 Evidence 集合是否等于录制时的那一份」；降低下限必须写明 `why`。
_Avoid_: Test suite, Benchmark, Eval set

**Run Suite**:
第三套测试（`run/`，`pnpm test:run`）：只问「一条 Run 是否还闭环」，用假时钟、Scripted LLM 与零 socket 的本地世界，把调度、重试、预算、取消、终态判定逐个钉住，整轮秒级。它与 `pnpm test`（每个单元是否还成立）、Regression Set（是否还读到同样的段落）分工互不替代：前者的失败说明代码错了，后者的失败说明世界变了，它的失败说明编排坏了。
_Avoid_: Integration test, E2E, Smoke test

**Search Endpoint**:
搜索适配器实际拨的 URL，来自 `MSA_SEARCH_ENDPOINT`，缺省是 provider 自己的地址。它是**部署形态**而不是开关：代理、内网镜像、夹具站点都只改这一个变量，代码里没有分支。页面地址不在此列——那是搜索结果给的，仍然要过 SSRF 与 robots。
_Avoid_: Base URL, Proxy flag, API host

**Report Suite**:
S2 的第四套测试（`report/`，`pnpm test:report`）：把 Regression Set 的十道题经 Plan → 一轮 Retrieve → Synthesize 跑成 Draft Report，模型是 Scripted LLM，页面来自 Cassette，零密钥零 socket。判四件事——成稿率（≥ 95%）、单 Run 成本（按价目表 ≤ $0.30，并核对元数据里的 `pricingVersion` 与分段 usage）、虚拟时长 p95 ≤ 180 s、墙钟 p95 ≤ 20 s，两个时长都把全部样本打进日志。`run/` 问「有故障时还收不收得住」，它问「没人捣乱时还交不交得出成品」，`pnpm test` 问「每个单元还成不成立」。
_Avoid_: E2E report test, Smoke report, Full run test

**Virtual Duration**:
Report Suite 里假时钟读出的时长：每次模型调用记 2 s、每页抓取记 0.8 s、每次退避记它自己的延迟，从不真的等待。它度量「一次 Run 允许多少次外部交互」，是 180 s 这类对真实网络的 SLA 唯一能被断言的地方；墙钟只负责抓「管线里塞了真实阻塞」。两者进同一份日志，红了就知道该看哪一个（ADR-0014）。
_Avoid_: Fake time, Simulated latency, Mock clock time

## 读面

**Read Surface**:
同一份事实的一种呈现方式：命令行、HTTP 的 JSON 与 SSE、浏览器里的页面。三处读的是同一份日志，所以一个数字在三处不一致是 bug，不是三种观点。
_Avoid_: UI, Frontend, Dashboard, Client

**Web View**:
浏览器里的一个页面，回答一个问题——这台上跑过什么、这一条走到哪了、这句话凭什么、哪里坏了。一个 View 只有一个责任，且从不写任何东西。
_Avoid_: Page, Screen, Tab, Route

**Snapshot-then-Stream**:
读一条可能还在长的 Run 的顺序：先取一次全量事件当快照，再开增量流，按序号去重；终态到达即关流，不再重连。它存在的原因是「流走完了」与「流断掉了」在客户端看起来是同一件事，而这个顺序让两者的区分不必依赖传输层。
_Avoid_: Polling, Live mode, Subscription