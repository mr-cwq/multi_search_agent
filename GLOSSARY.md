# Multi Search Agent

一次研究任务从提问到带引用报告的领域语言。工程阶段与流水线节点在此严格区分，避免同一个词承担两种含义。

## 任务与流程

**Run**:
一次完整的研究任务，从收到提问到产出报告为止，是成本、耗时、状态与失败的最小归属单位。
_Avoid_: Job, Task, Query, Session

**Run Event**:
Run 日志里的一条不可变事实（创建、状态迁移、Step 生命周期），带按 Run 稠密的序号。Run 的当前状态是这些事件折叠出的投影，不是与日志并列的另一份记录。
_Avoid_: Log entry, Audit row, Message

**Stage**:
版本内的一个工程阶段，以一组可验收的质量属性为界，出口处有闸门。
_Avoid_: Phase, Milestone, Sprint

**Gate**:
一个 Stage 的出口，是一条命令，也是该 Stage 验收标准的唯一定义。闸门由 `scripts/gate-steps.json` 声明（`extends` 继承上一道、`insertBefore` 定插入位置、`requires` 声明必需的环境变量），`scripts/gate.mjs <gate>` 展开成按序步骤逐条执行。缺少 `requires` 里的变量时闸门在第一步之前以退出码 2 结束并指名缺什么——不跳过、不报绿。`gate:s1` 是无密钥的（eval 全靠 Cassette 回放），`gate:s1:live` 需要 key 且走真网络。
_Avoid_: Pipeline, Check, Script, Test suite

**Live**:
相对 Replay 的运行形态：真实 DNS、robots.txt、限速与 socket，真实的检索源与页面。Live 只能断言阈值与两次运行的重合率，不能断言与录制一致——网页会变，那不是回归。
_Avoid_: Real, Prod, Online

**Step**:
Run 流水线中的一个执行节点，有明确输入、输出与失败语义。
_Avoid_: Stage, Node, Phase

**Retrieval Round**:
一次完整的"检索 → 抓取 → 抽取"循环；Run 包含一到多轮，第二轮由证据是否充足触发。S1 里一轮就是 `retrieve(question, deps)` 的一次调用，产出 `Retrieval`（documents / evidence / skips）。
_Avoid_: Iteration, Loop, Pass

**Query Rewrite**:
把一个研究问题展开成若干子查询的一步确定性变换，产出用于检索的查询串；它本身不是证据。
_Avoid_: Expansion, Paraphrase, Reformulation

**Degrade**:
触及 Budget 上限时的确定性收缩策略，表现为减少轮次或检索源，而不是中断 Run。
_Avoid_: Fallback, Throttle, Kill switch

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
「足够读了多少」的判定：至少 8 条 Evidence 且来自至少 3 份 Document。单个页面被反复引用不算佐证。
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
报告中的一条断言，是对研究问题的一个可判断真假的表述。
_Avoid_: Statement, Fact, Assertion, Finding

**Citation**:
Claim 到 Evidence 的映射；一条 Claim 至少需要一条可解析的 Citation 才算被支撑。
_Avoid_: Reference, Footnote, Link

**Unsupported Claim**:
没有可解析 Citation 的 Claim。
_Avoid_: Hallucination, Unverified claim, Low-confidence claim

**Support Gate**:
报告发布前的硬性检查，判定每条 Claim 是否被 Evidence 支撑，并剔除 Unsupported Claim。
_Avoid_: Filter, Validator, Fact-check

## 交付与约束

**Budget**:
单个 Run 的成本上限，触顶即 Degrade。
_Avoid_: Quota, Spend limit

**Report**:
Run 的交付物，由 Markdown 正文与结构化 Claim / Citation / Evidence 集合共同构成，只有通过 Support Gate 才成立。
_Avoid_: Output, Answer, Summary

**Cassette**:
一次 Run 的外部输入留档：每个查询的 provider 响应体，以及每个被接受页面的原始 HTML，按规范化 URL 存放。它只在两个对外端口上记录（搜索传输层与抓取器），因此回放走的是同一条生产代码路径，而不是另写一份。
_Avoid_: Fixture, Mock, Snapshot, Recording

**Replay**:
用 Cassette 代替网络跑一次 `retrieve`：时钟冻结在 `recordedAt`，URL 与页面全部来自留档，不开 socket、不读密钥。回放与录制用同一套抽取器与选择策略，所以它能红在代码上，而不是红在夹具上。
_Avoid_: Mock run, Offline mode, Simulation

**Regression Set**:
一组固定的研究问题及其验收断言，用于每次改动后判断 Run 成功率是否回退。每题带 `minEvidence`、`minFetchSuccessRate`、`maxAvgPageBytes`，并额外比对「回放产出的 Evidence 集合是否等于录制时的那一份」；降低下限必须写明 `why`。
_Avoid_: Test suite, Benchmark, Eval set
