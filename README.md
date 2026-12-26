# Multi Search Agent

一个 TypeScript 写的多源研究 agent：给它一个问题，它规划子查询、检索、抓页面、抽证据，写出一份**每句话都能回溯到某个页面某一段**的报告；做不到的句子不会被偷偷留下，而是带原因码留在报告里。

[![CI](https://github.com/mr-cwq/multi_search_agent/actions/workflows/ci.yml/badge.svg)](https://github.com/mr-cwq/multi_search_agent/actions/workflows/ci.yml)

`v0.1.0` · Node `>=22.23.0` · pnpm `12.29.0` · 五个阶段（S0–S4）全部收口，`pnpm gate:s4` 十六步在 Linux 与 Windows 上双绿。

## 这是什么

一次 **Run** 是流水线上的一串 Step：

```
plan ─→ retrieve（1–3 轮）─→ synthesize（草稿）─→ support-gate ─→ report
```

三件事决定了它不是"又一个 RAG demo"：

**引用必须可复核。** `support-gate` 是独立的一个 Step，不是 synthesize 里的一个函数。它逐条解析草稿里的引用，四条原因分两族：`no_citation` / `missing_evidence` 是模型的错，`offset_mismatch` / `source_gone` 是库的错。剔除的 Claim 带原文与原因码留在报告里——读者要能分清"证据不足"和"检索写坏了"。全被剔除时整步失败（`E_NO_SUPPORTED_CLAIM`）且不出版，不会出版一份空壳。

**失败必须能定位。** 事件的唯一真相是 append-only 的 `run_events`，`runs` / `steps` 是它的投影，两者拒绝同一批非法迁移。任何失败的 Run，三条命令之内能拿到失败的 Step、错误码和**第一次**失败的时间：

```sh
pnpm msa inspect <run-id>      # 事件时间线 + failures 块
pnpm msa export <run-id>       # 全量事件 JSONL，脱敏后
pnpm msa run report <run-id>   # 已出版的报告，或说清它走到哪儿了
```

**换源、换模型是配置，不是改代码。** `searchSource: "brave" | "fixture"`、`model` / `baseUrl` / `llm: "openai" | "scripted"` 都在配置里；调用点对来源零感知。

## 快速开始

```sh
pnpm install
pnpm build

export MSA_API_KEY=…        # 检索
export MSA_LLM_API_KEY=…    # 模型

pnpm msa db migrate                                  # 建/升级运行库（幂等）
pnpm msa run start --question "SQLite FTS5 怎么排序"
```

`run <id>` 是 `run start` 的第一行输出，在任何工作开始之前——所以随时都有 id 可以 inspect。退出码就是这次 Run 的判定：

| 码 | 含义 |
| --- | --- |
| 0 | 成功（`degraded` 也是成功——降级是结局的一种，不是失败） |
| 1 | 失败 / 没有报告 / 程序自身异常 |
| 2 | 输入在 Run 开始之前就被拒 |
| 3 | 预算付不起下一步 |
| 4 | 被取消 |
| 5 | 来源拒绝了（robots.txt、体积、内容类型） |

**不给密钥也能跑**：`eval/` 里十道题的 cassette 是作者写的合成夹具，回放不开 socket、不读密钥：

```sh
pnpm test:eval
pnpm msa run start --question "…" --search-source fixture   # 需要一份录制目录
```

只读的 HTTP 面（不调度任何东西，只读那个 SQLite 文件）：

```sh
node apps/api/dist/index.js     # PORT=3000，HOST 默认 loopback
# GET /healthz  /metrics  /runs  /runs/:id  /runs/:id/report  /runs/:id/events (SSE)
```

## 命令

```sh
config show            打印生效配置（含每个字段来自 flag / env / 文件 / 默认值）
db migrate             建或升级运行库
run create --question  只建 Run，打印 id
run start --question   建、跑到底、边跑边打事件
run resume <id>        从日志继续，先修日志再驱动
run report <id>        已出版报告（Markdown，或 --json）
inspect <id>           状态 + 事件时间线 + 失败 Step
export <id>            事件日志 JSONL（stdout 或 --out）
metrics                全部 Run 的指标，Prometheus 文本
search --query         只走检索这一条腿
eval record            真跑一题并写下一份 cassette
```

`--search-source brave|fixture`、`--out`、`--db`、`--data-dir`、`--budget-usd`、`--stale-after` 等旗帜见 `pnpm msa --help`。

## 配置

`msa.config.json`（可选，缺省值都在 `contracts/config.ts` 里）：

```json
{
  "configVersion": 1,
  "model": "gpt-4o-mini",
  "baseUrl": "https://api.openai.com/v1",
  "llm": "openai",
  "searchSource": "brave",
  "logLevel": "info",
  "dataDir": ".msa",
  "budgetUsd": 0.3
}
```

密钥**只走环境变量**，配置文件里写了也不读。每个变量都在 `.env.example` 里，且有一道守卫把 `.env.example` 与代码里的 `*_ENV` 声明做双向比对——缺一个就红。

CLI 不解析 `.env` 文件。要么 `export`，要么用 shell 注入：

```sh
set -a; . ./.env; set +a
```

## 架构

模块化单体，七个层，方向只能向下（`eslint` 的 per-layer `no-restricted-imports` 与 `tsc -b` 的 project references 各拦一次，`test/guards/boundaries.test.ts` 拦它们有没有失效）：

```
domain         纯领域：Claim、Citation、Budget、Run Outcome……
contracts      端口与 schema（zod）：Config、RunEvent、错误注册表、Report
application    用例：管线各 Step、Support Gate、inspect、export
ports          对外部世界的接口：SearchPort、LlmPort、Fetcher、Store
adapters       实现：Brave、OpenAI 兼容、SQLite、cassette、OTel、pino
pipeline       把 Step 串成一次 Run
observability  指标折叠、日志、遥测
```

三条不变量值得单独说：

- **事件优先。** 写 Run 的一切都在一个 `BEGIN IMMEDIATE` 事务里先把事件写进 `run_events`，`runs` / `steps` 由投影得到。迁移 append-only，已执行的 SQL 会被 hash 进 `schema_migrations`，改一条已跑的迁移会以 `E_STORE_CONFLICT` 失败而不是悄悄偏离。
- **产物与日志分家。** 日志只记产物 hash，正文在 `step_outputs` 侧表（带 schema 版本与自己的 hash）。`resume` 的短路判据是"事件说成功 **且** 侧表真有那一行"——只有事件没有产物时不信它，用 `step.reopened` 重开。
- **钱是整数。** 预算与计费全程微美元（1 USD = 1e6），只在输出时折算成 `cost_usd` 六位小数；每次结算把当时的 `pricingVersion` 一起落库，所以旧账能重算。未登记的模型不给价、直接拒绝，绝不按 0 计。

韧性在 Run 的边界内：连续 3 次 transport 失败打开检索熔断（不跨 Run 持久化）、429 读 `Retry-After` 并与退避取较大者封顶 5 s、抓取预算按 Step 聚合（20 s）。降级只写 `run.degraded`，不改变退出码。

## 测试与闸门

每套测试只回答一个问题，互不替代：

| 命令 | 回答的问题 |
| --- | --- |
| `pnpm test` | 每个单元还成立吗（带覆盖率阈值：lines 89 / functions 94 / branches 79） |
| `pnpm test:eval` | 十道题的回归集还读到同样的段落吗（回放，零密钥零 socket） |
| `pnpm test:run` | 有故障时 Run 还收得住吗（假时钟 + scripted LLM） |
| `pnpm test:report` | 没人捣乱时还交得出成品吗（成稿率、单 Run 成本、两种时长 p95） |
| `pnpm test:claims` | 溯源闸门的四个原因码还对吗（四类夹具 + 篡改负例） |
| `pnpm test:metrics` `test:inspect` `test:resilience` `test:configswap` | 两个读面同一份字节 / 三条命令定位失败 / 三件韧性 / 一个调用方两套配置 |
| `pnpm test:load` | 十个 Run 同时跑还守得住 1.5 GB、不留句柄吗 |
| `pnpm negative` | 那些守卫自己还会变红吗（含对非法 import 真跑 `eslint` 与 `tsc -b`） |
| `pnpm test:secrets` | 树里和 `dist/` 里有没有密钥形态的字符串 |
| `pnpm web:build` `web:contract` `web:unit` | 页面的引用是否只在 `/ui/assets/` 且无内联 / 页面的第二入口是不是同一批对象 / DOM 下的三张视图 |
| `pnpm web:xss` `web:a11y` | 攻击样本进来后 DOM 里是不是只剩白名单节点 / 每个控件有没有名字、标题有没有跳级、`aria-controls` 指不指得到东西 |
| `pnpm web:e2e` | 真浏览器里加载一次：列表→详情→报告、时间线自己长到终态、流打不开的横幅、键盘可达（零外网、零真模型） |

闸门是阶段出口，也是该阶段验收标准的**唯一**定义——声明在 `scripts/gate-steps.json`，`scripts/gate.mjs` 展开执行，CI 与 nightly 只调闸门、不重列步骤（`test/guards/gate.test.ts` 盯着三处不漂移）：

```sh
pnpm gate:s4          # 十六步：lint typecheck build test negative eval run report claims
                      #        metrics inspect resilience configswap load secrets audit
pnpm gate:s5          # 十九步：上面十六步 + web:build web:contract web:unit
pnpm gate:s6          # 二十一步：再 + web:xss web:a11y
pnpm gate:s7          # 二十二步：再 + web:e2e（CI 跑这一条）
pnpm gate:s1:live     # 需要 MSA_API_KEY，走真网络
pnpm gate:s2:live     # 需要两个 key，真模型真网络
```

缺 `requires` 里的变量时闸门在第一步之前以退出码 2 结束并指名缺什么——不跳过、不报绿。

容器（交付但不在 v0.1.0 验收项内）：`Dockerfile` 两阶段、非 root、`HEALTHCHECK` 探自身 `/healthz`、入口先 migrate 再服务；nightly 有独立 job 构建并探 `/healthz`、`/metrics` 与 `/ui`（后者还要求响应里带上 `/ui/assets/` 挂载点，否则一个 200 的空壳也能算过）。运维手册见 [`docs/runbook.md`](docs/runbook.md)。

## 目录

```
apps/cli        msa 命令（薄：组装 + 打印）
apps/api        Fastify 读面：/healthz /metrics /runs/:id /events(SSE)
packages/core   domain contracts application ports adapters pipeline observability
eval/           十道题的回归集与 cassette 回放
run/ report/ claims/ metrics/ inspect/ resilience/ configswap/ load/
test/guards/    那些"守卫自己的守卫"
scripts/        gate.mjs 与 gate-steps.json
docs/adr/       0001–0023，按决策记，不按时间
docs/plan/      版本与阶段清单
```

## 文档

- [`GLOSSARY.md`](GLOSSARY.md) —— 这个项目自己的语言。Run / Step / Attempt / Evidence / Claim / Citation / Degrade / Gate 在这里有且只有一个意思，写完代码再回来对词。
- [`docs/adr/`](docs/adr) —— 每个"为什么这样而不是那样"。
- [`docs/runbook.md`](docs/runbook.md) —— 起、看、救、清。
- [`docs/plan/v0.1.0-stages.md`](docs/plan/v0.1.0-stages.md) —— 五个阶段与它们的出口闸门。
- [`AGENTS.md`](AGENTS.md) —— 构建、验证与数据层的速查（人和 agent 都看这个）。

## 不做什么

v0.1.0 明确不做：告警规则与通知渠道、线上部署、分布式追踪后端、DAG 调度器、向量库、Postgres / Redis、跨 Run 的熔断状态、prompt 全文落盘（只记 hash 与 token 数）。OTel exporter 默认 no-op，是一个开关而不是依赖。

## 状态

`v0.1.0` · 五个阶段全部收口 · issue 全部关闭 · 没有发布到 npm（`private: true`，按需 `pnpm build` 后从 `dist` 运行）。
