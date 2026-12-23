# 评测靠回放真实输入，不靠重新实现一遍流水线

S0 承诺了一个 eval 区一直没建。#28 建它时遇到的第一个岔路是：回放应该发生在哪一层。如果回放是一套「离线版检索」，那它测的是那套重写版，而不是生产路径 —— 一个被 eval 覆盖 100% 却从未被用户跑过的分叉。本 ADR 记录由此推出的决定：**记录发生在两个对外端口的缝上，回放复用同一批对象。**

## Decision

**一、记录是 tee，不是一个模式。** 只有两处留档：

- **抓取侧**：`recordRetrieval` 包住调用方传入的 fetcher（`recordingFetcher`），把已经通过 `fetchPage` 关卡的页留档。`FetchedPage.text` 对 HTML 就是**原始 HTML**（抽取发生在 `ingestPage`），所以留档存 `text` 即满足「存原始页面、抽取器真跑」，回放不需要嗅探编码。
- **搜索侧**：`recordingJsonFetch` 包住 provider 的传输层，留的是**响应体原样**，不是解析好的 `SearchHit`。

因此回放的搜索腿是 `createBraveSearchPort({ apiKey: CASSETTE_API_KEY, json: replayJsonFetch(cassette) })` —— 同一个适配器、同一个字段映射，只是传输层来自磁盘。留 `SearchHit` 会让回放绕过 Brave 字段名的映射，而那里正是 provider 变更真正会崩的地方。

**二、回放冻结时钟。** Cassette 存 `recordedAt`，回放用 `frozenClock(recordedAt)`。Selection 按时效加权，不冻结则同一条录制一个月后排序漂移，eval 会报一次从未发生的回归。

**三、回放不跑 SSRF 门。** `replayResolve()` 直接构造 `FetchTarget`，地址用 TEST-NET-3（`REPLAY_ADDRESS`）。门存在的理由是「拨号前先问这个地址能不能拨」，而回放不开 socket：没有要保护的对象，也没有可批准的真实地址。把真 port 接上去会得到 `ENETUNREACH`，那是正确答案而不是需要修的 bug。

**四、录制世界用假 origin，靠 mirror 拨号。** 页面挂在 loopback 上，但对外 URL 是 `http://corpus.eval/p/<slug>`；`mirrorFetcher` 在录制时把 target 改写成 `127.0.0.1:<port>`，再把返回的 `url` 改回 canonical。cassette 的键因此跨机器、跨端口稳定 —— 否则每次录制都会因端口号不同而生成一份新 cassette。

**五、Cassette 是四个可读文件，且允许缺页。** `search.json` / `pages.json` / `pages/<sha256(url)>.html.gz` / `expected.json`。manifest 里列了但文件不存在的页，载入为 `Cassette.missing`，回放时自然 miss 成 `cassette_miss` Fetch Skip。删掉一页就是「这题该红在抓取成功率上」的那个实验，不需要构造一份坏的 cassette。

**六、语料是自撰页，不是抓来的文章。** 公开仓库里重发真实文章同时是版权、链接腐烂与隐私问题；而回归集要证明的是「还能读出同样的段落」，自撰页足够，且能稳定多年。

## Considered Options

- **在 `FetchPort` 上留档**：那一层的 `FetchResponse` 是字节流，留档要么重放流要么改成缓冲，而 #20/#21 已经把它测透了；在 fetcher 缝上留档只需存已解码的 `text`。
- **另写一个 cassette 搜索适配器**：多一份与 Brave 适配器并行维护的映射，且回放不再验证生产映射。
- **回放用系统时钟**：录制后立刻跑是绿的，一个月后是红的，而代码没变。
- **回放也跑 SSRF/robots**：两者都要求真实地址与真实站点，而回放的世界里两者都不存在；绕开它们的是 harness 自己选地址，在生产里这一点由 `resolveTarget` 负责。
- **用真实网页做语料**：见六。

## Consequences

- `Retrieval` 多了一个 `fetches: { attempted, succeeded }` 字段，只为让「抓取成功率」成为可断言的值；它是个产品接口，不只服务 eval。
- `cassette_miss` 进入了 `FETCH_REASONS`，因此成了词汇表里的正式 reason：只有回放能产生它。
- eval 除了票面的四条断言，还比对「回放产出的 Evidence 集合是否等于 `expected.json`」：阈值能挡量，挡不住「八条不同文字的段落」。代价是**流水线行为一改就要重录**（`pnpm eval:seed`），并在提交里一起看 `expected.json` 的 diff。
- `pnpm test:eval` 不在 `pnpm test` 里：它是回归闸门的输入（#29 的 `gate:s1`），不是每次红绿的秒级反馈。
- 回放不覆盖 robots 与 politely 的时序行为：那些是 #22 的合同测试的职责，回放只覆盖「读到了什么」。
