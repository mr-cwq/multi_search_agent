# 指标有了第二个形状，而 `/metrics` 不长两副面孔

`GET /ui/metrics` 返回 JSON（家族的 name/type/help 加两种样本数组），`GET /metrics` 继续只输出 Prometheus 文本。两个端点读同一个折叠，一条测试钉住它们的家族集合相等。

## 背景

`/metrics` 的正文是 Prometheus 文本（0.0.4），被三条断言钉着：`metrics/parse.test.ts` 用一份从规范写起的严格 parser 读它，`msa metrics` 与它渲染出同字节，S4 的六条诚实断言在它上面数家族与样本。它的消费者是 scrape——Prometheus、`curl`、`msa metrics`。

S5 的读面要一张「家族 / 类型 / 样本数」的表。这件事文本里全都有，问题在于**读它要一个 300 行的严格 parser**，而那份 parser 住在 `test/support/`：它的严格性只对「我们自己发的字节」有意义，对别人发的字节，严格是错的态度。

同时，服务端手里本来就有结构化对象——`collectMetrics` 返回的注册表在 `render()` 之前就是计数器与直方图样本的集合。JSON 这件事在服务端是免费的，在客户端是省掉一次重写。

## 四个候选

1. **前端写一个精简解析器。** 零后端改动。代价：`owningFamily` 那类判断（`_bucket`/`_sum`/`_count` 归谁）要在第二处再写一遍，而它正是那份 parser 里最容易写错的一段。
2. **内容协商**：`/metrics` 按 `Accept` 出文本或 JSON。一个 URL 两副面孔，`curl` 默认 `*/*` 会拿到哪一副取决于实现细节，而「scrape 端点回什么」不该是一个需要读代码才知道的问题。
3. **新端点 `GET /ui/metrics`，形状复用一个已有契约。** 样本直接用 `CounterSample` / `HistogramSample`——`run.metrics` 事件已经在用这一对 schema，所以「一个样本长什么样」在全仓只有一份。
4. **把 parser 搬进 core 并导出到 `./browser`。** 生产代码里多一个只服务测试严格性的读者，而 `msa metrics` 与 `/metrics` 的同字节断言也随之失去「唯一读者」的清晰度。

## 选择

第三个。形状定为：

```
{ build: { version, node },
  families: [{ name, type, help }],
  counters: CounterSample[],
  histograms: HistogramSample[] }
```

`type` 与 `help` 单独一张 `families` 表，而不是塞进样本：样本 schema 是 `run.metrics` 在用的那一对，改它就要动事件契约；而「哪个家族是 counter」是 `# TYPE` 行的等价物，它属于家族不属于样本。也**不做**「按家族嵌套」——嵌套装不下「样本的家族没有声明过」这种现实，而那在 JSON 读面里不该是 500。

契约落 `contracts/metrics-snapshot.ts`，`satisfies z.ZodType<MetricsSnapshot>`——和 `RunSchema`、`ReportAnswerSchema` 一样，改领域不改契约（或反过来）会让 `pnpm typecheck` 红。

## Consequences

- **两个读面必须同源，且有一条断言。** `apps/api/test/metrics-json.test.ts` 解析 `/metrics` 的文本、取家族集合，与 `/ui/metrics` 的 `families` 名字集合 `toEqual`。漂移只有两种方式：折叠出两个，或其中一处过滤，两种都会被这条测试抓住。
- **`/ui/metrics` 是读面，不是 scrape 端点。** `no-store`、只接受 `GET`、不进 `Cache-Control: immutable` 那一族；它没有时间戳参数，也没有 `# HELP` 之外的元数据。
- **加一个指标族不需要改前端。** `families` 是数据，表按它渲染；S4 那六条虚构家族的守卫仍然是唯一要更新的地方。
- **代价是一个端点、一份契约、一个兼容承诺。** 这是读面的第三次扩展（前两次是 `/runs/:id/events` 与 `/runs/:id/report`），所以它进 `GLOSSARY.md` 的 Read Surface 时不需要新词条——第三次实例不构成新概念。
- **`/metrics` 一个字不改。** 它的十六个家族、`msa metrics` 的同字节断言、S4 的诚实断言全部原样成立；这条决定唯一动到的既有字节是 `apps/api` 的两个依赖（静态托管与压缩），而它们在第 9 条 AC 里被逐个点名。
