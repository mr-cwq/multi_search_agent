# 三套测试，各答一个问题

`pnpm test` 问「每个单元是否还成立」，Regression Set 问「是否还读到同样的段落」，`run/`（`pnpm test:run`）问「一条 Run 是否还闭环」。三者不可互相替代，所以第三套单独存在：它的每一条断言都必须跨过调度器、三个 Step Runner 与真实存储，而这一点正是单元测试结构上看不见的东西。

标题里的「三套」是写下这个 ADR 时的数目。此后又添了两套，各自回答一个别人回答不了的问题：S2 的 `report/` 问「没人捣乱时还交不交得出成品」，S3 的 `claims/` 问「闸门有没有说错原因码」。见文末「后来添的两套」一节。

## 为什么不是「多加几个集成测试」

前两套各自的盲区是具体的：

- **单元测试**能证明 `delayFor` 返回 500 再 1000，却证明不了「一次 transport 失败真的让 run 等了两回、第三回成功、账单只算成功的那次」。那要一条完整的流水线。
- **Regression Set（cassette 回放）**能证明检索还读到同样三段话，代价是它绑在真实站点与录制时间上：它红，可能是世界变了。判断「编排坏了」需要一套不依赖外部世界的判据。

于是第三套把两个端都换成夹具（模型的答案、站点的字节），中间全用真的：调度、重试、预算账本、取消、终态判定、SQLite 事件日志。这样它红的时候，红的一定是编排。

## 三条硬约束

1. **零密钥、零网络**。搜索答案与页面字节都是内存里的字符串，`FetchPort` 从不开 socket；连 SSRF 与 robots 都是真的，只是站点从不解析到真实地址。整轮 3 秒内，单文件可单独跑。
2. **假时钟**。退避序列断言 500/1000，而不等 1.5 秒：等待变成可读的数字（`clock.waits`），不是一段熬过去的时间。
3. **`kill` 也是真的**。`run/support/run-child.mjs` 是一个真子进程，写真的 SQLite，被 `SIGKILL`（Windows 上是 `TerminateProcess`，语义相同）之后由第二个进程 `resume` 收尾。它是唯一的 `.mjs`，因为 `spawn` 与 `SIGKILL` 之间没有东西替它转译 TS——这也是整套里唯一需要 `pnpm build` 的文件。

## 后来添的两套

**`report/`（S2，GLOSSARY 记作第四套）**：把 Regression Set 的十道题经 Plan → Retrieve → Synthesize 跑成草稿报告，模型是 Scripted LLM、页面来自 Cassette，零密钥零 socket。它问「没人捣乱时还交不交得出成品」，`run/` 问「有故障时还收不收得住」。

**`claims/`（S3，第五套）**：`pnpm test:claims`，问的是**闸门自己有没有说错话**：一条 claim 被剔除时，回来的原因码是不是那一个（`no_citation` / `missing_evidence` / `offset_mismatch` / `source_gone`），以及一处坏数据会不会连坐同批的好 claim。它不进 `pnpm test`，因为它问的不是「单元是否成立」，而是四个码的边界。

它的夹具遵守同一条纪律：**只坏数据，不坏代码**。给证据库套一层装饰器，让一条 evidence 的 offset 偏一位、或让它所在的页面读不出来；另有一条用例在真 SQLite 文件上 `UPDATE evidence SET char_offset = char_offset + 1`，证明适配器写下的行就是闸门读到的行。零密钥、零 socket，整轮 1 秒内。

那条改库的用例要自己说 SQL，所以根 `package.json` 也声明了 `better-sqlite3` 与它的类型（与 `packages/core` 同一版本，不是新包）：pnpm 不共享依赖，根级套件只能自己声明。白名单在 `test/guards/package-contract.test.ts` 里同步登记。

## Consequences

- 编排层的行为变更必须能在 `run/` 里表达；做不到，说明那个行为还没接在约定接缝上。
- 一条用例失败时先问它属于哪一套，而不是先怀疑夹具：五套的失败含义不同。
- `gate:s2` 把 `test:run`、`test:report` 与 `test`、`test:eval` 并列（ADR-0017 的 gate 链），`gate:s3` 再加 `test:claims` 一步，理由相同：三套问的不是同一个问题，红的时候要能一眼看出红在哪。
- 子进程用例让「进程死掉之后的日志」变成可测对象：`running` 的 Step、丢失的产物、游标位置，全都能在下一进程里断言。
