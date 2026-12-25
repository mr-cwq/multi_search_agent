# 遥测是旁路

Tracing 是一个端口，有四个方法（`withRun` / `withStep` / `withLlmCall` / `withFetch`），每个只做一件事：跑一段异步体，然后告诉 span 它跑得怎么样。默认实现是恒等函数，配了 `MSA_OTEL_ENDPOINT` 才加载 SDK。**调用方永远观察不到 span 的存在。**

## 背景

S4 要为编排器、Step、模型调用与页面抓取各生成一个 span，且明确两条约束：exporter 默认 no-op；prompt 默认不落全文。

天真的做法是「有 span 就上报，没配 endpoint 就跳过」——那意味着每个调用点写 `if (telemetry)`，也意味着「这次 Run 的判定」与「这次 Run 有没有配 tracing」两个问题在代码里纠缠。测试里更糟：一个依赖全局 provider 的 tracer，会让同一套用例在没有 endpoint 的 CI 与配了 endpoint 的机器上走不同分支。

## 三个候选

1. **OTel 自动插桩 + 全局 provider。** 装 `auto-instrumentations-node`，让 `http`、`undici`、`fastify` 自己长 span。省代码，但它把「有没有 span」变成环境事实而不是代码事实：同一个函数在两种机器上跑不同路径，而 `@opentelemetry/auto-instrumentations-node` 会连带几十个包，与「依赖是审过的决定」直接冲突。
2. **端口 + 恒等默认。** `Telemetry` 端口只有四个 `with*` 方法，`identityTelemetry()` 原样返回 `fn()`；真正加载 SDK 的实现放在 adapters 里，由 wiring 在启动时按 endpoint 决定装哪一个。
3. **自己写 span 表。** 往 SQLite 里写 span 行。它把遥测变成第二个库、第二条迁移线、第二次一致性证明，而 span 本来就是「看过就走」的东西。

## 选择

第二个。判断它的不是「更干净」，而是一句话：**一个 Run 读不到自己的 span。** 因为没有 `with*` 的返回值带 span 信息，调用点无法据此分支，所以「配了 tracing 的机器上 Run 的行为不同」在类型层面就不可能发生。

SDK 用 `import()` 在加载器内部引入，所以没配 endpoint 的构建连一行 SDK 代码都不求值。exporter 是自己写的（约二十行的 OTLP/HTTP JSON，走抓取器已经在用的 `undici`），不用官方 `exporter-trace-otlp-http`：它的 protobuf 运行时是这个 payload 已经会写的前提下，多出来的第二个序列化器与第二个依赖。

## Consequences

- **四个 wrapper 就是全部表面。** 没有 `getTracer()`，没有 `startSpan()`，没有「手动记一条事件」。要加一种 span，就是加第五个 `with*`，而不是让某个调用点拿到 tracer。
- **span 只带 outcome 与 code。** `SpanFacts` 是 `{ outcome?, code? }`，值都来自领域已经关好的集合。没有属性袋，因此「prompt 全文会不会被顺手写进 span」不是一个需要靠复查挡住的问题。
- **headers 变量是 SDK 自己的名字。** `OTEL_EXPORTER_OTLP_HEADERS` 被读取，不新增变量、不携带密钥——一个环境变量能发明的东西，就不该由这个仓库发明。
- **失败不阻断。** 上报 span 失败不会让一个已经花完预算、已经产出报告的 Run 变成失败。旁路的反面不是「重要」，是「第二个判定者」。
- **端口在 `ports/`，SDK 在 `adapters/`。** 上面几层只认识 `Telemetry`，因此 `pnpm test` 里永远是恒等实现：零 socket、零 exporter、零分支。
