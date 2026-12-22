# 模块边界：六层单向依赖，四道检查点

`packages/core` 内部按依赖方向切成六层，箭头只许向下：`domain ← contracts ← ports ← application ← adapters / pipeline`。另有一个横切的 `observability`（指标、构建信息），只许依赖 `domain` 与 `contracts`，供 `adapters` 与 `pipeline` 使用。`ports` 已在 S1-01 建出（见 Amendment）；`pipeline` 目录仍未出现，留给 S2 的 Step 实现。

`domain` 是纯 TypeScript：零 npm 依赖，不读时钟、不读文件、不读环境变量，失败一律返回 `Result<T, AppError>`。`contracts` 是唯一允许依赖 `zod` 的层，负责 `unknown → 领域类型`。`ports` 放外部能力的接口，只依赖 `domain` 与 `contracts`。`application` 依赖 `domain`、`contracts` 与 `ports`，同样不 throw。`adapters` 是唯一允许碰 `zod`、`pino`、`jsonc-parser` 与 `node:*` 的层，`fastify` 只在 `apps/api`。

## Considered Options

- **六个独立包（`@msa/domain`、`@msa/contracts`…）**：边界最硬，靠 pnpm 依赖图就够；代价是六个 `package.json`、六份 `exports`、六次 workspace 解析，且每次跨层改动都要动 manifest。0.1.0 只有一个交付物，收益不抵成本，留到真的需要独立版本化时再升级。
- **只用 `eslint-plugin-boundaries`**：它按解析后的模块元素判归属，表达力更强；但它是又一枚依赖，且元素识别依赖解析配置，越界夹具得先让解析成立才能证明规则会红。
- **只靠人 review**：等于没有检查点。

## Consequences

四道检查点，各自能独立抓到不同的越界：

1. **lint**：`eslint.config.js` 里的 `no-restricted-imports` 按层生成规则，同时禁"向上的相对导入"和"该层不该用的 npm 包"。选核心规则而非插件，是因为它零新增依赖，且只匹配导入字符串，行为确定。
2. **tsc project references**：每层一个 composite 工程（`packages/core/<layer>.tsconfig.json`），`pnpm build` 走 `tsc -b`。向上导入的模块不在本工程文件表里、也没有 reference，直接报 `TS6307`。
3. **package exports**：`@msa/core` 只暴露 `"."`。`@msa/core/dist/domain/run.js` 这类深路径在 build 后导入必失败（`ERR_PACKAGE_PATH_NOT_EXPORTED`），调用方只能走 barrel；`apps/*` 另有一条 lint 规则禁止深路径。
4. **CI 负向夹具**：`test/guards/boundaries.test.ts` 真往层目录里写越界文件，然后真跑 `eslint` 与 `tsc -b`，断言两者都非 0；另有一条"合法的向下导入必须通过"正向对照，防止规则把正常代码也拦了。把任何一道规则删掉，这个 guard 立刻红。

代价：`pnpm build` 从单工程变成图构建，第一次构建多几百毫秒；`dist` 里多出六个 `.tsbuildinfo`；新增一层时必须同时补一个 `<layer>.tsconfig.json` 和 `LAYERS` 表里的一行，漏掉就会被 guard 抓住。

## Amendment 2026-12-22（S1-01）：`ports` 移到 `application` 之下

本 ADR 原先写的是 `domain ← contracts ← application ← ports ← adapters`，让 `ports` 位于 `application` 之上。S1-01 落地时这条箭头装不进去：`RunStore` 一旦搬进 `ports/`，`application/create-run.ts` 就要 `import type { RunStore } from "../ports/run-store.js"` —— 而按原箭头那是向上导入，`tsc -b` 直接报 `TS6307`，用例连自己调用的接口都写不出来。

这不是实现困难，是箭头方向错了。端口存在的理由是「用例需要一个能力，但不知道谁来提供」，所以依赖必须从用例指向接口：`domain ← contracts ← ports ← application ← adapters / pipeline`。改动落在三处，互相独立校验：`packages/core/ports.tsconfig.json` 只引用 `domain` 与 `contracts`；`LAYERS` 表里 `application` 不再禁 `ports`、`ports` 改为禁 `application`；`test/guards/boundaries.test.ts` 的负向夹具新增「`ports` 向上导入 `application` 必须红」，正向对照仍是 `adapters` 导入 `domain`。

`pipeline` 未受影响，它仍在 `adapters` 之上，等 S2 建目录。
