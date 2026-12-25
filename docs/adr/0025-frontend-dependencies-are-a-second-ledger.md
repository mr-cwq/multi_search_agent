# 前端依赖是第二本账

`apps/web` 可以依赖 React 与 Vite；`packages/core` 永远不许出现任何 UI 依赖。两本账由 `package-contract.test.ts` 的白名单按 manifest 分文件管，一个包出现在错误的账本里会让闸门变红。

## 背景

0.1.0 的核心是 14 个依赖、零 UI 库，这是刻意的：每一个都能说出为什么在（`better-sqlite3` 是唯一见过磁盘的东西，`linkedom` 是唯一见过别人 HTML 的东西，`zod` 是唯一见过模型 JSON 的东西）。加一个 web 前端，最省事的路径是把 React 塞进 root 的 devDependencies，然后在 core 里 `import` 一个 hook——那样三个月后没人说得清「这个包能不能进浏览器」。

同时，浏览器确实需要 core 的**一部分**：状态枚举、四个剔除原因码、指标名、报告形状。而 `packages/core` 的 barrel 会把 `better-sqlite3` 一起拖进来，Vite 打包时直接撞 `node:` 内建。

## 三个候选

1. **一个 `packages/contracts` 纯类型包，core 与 web 都依赖。** 最干净，但要把 `contracts/` 整个目录搬走并改写 0.1.0 的分层——那是一次跨全仓的机械改动，而 0.2 的目标不是重构后端。
2. **core 加一个 `./browser` 子导出。** `exports` 增加 `"./browser"`，那个模块只 re-export 零运行时依赖的常量与类型；eslint 加一条规则，禁止它 import 任何碰 node 的东西。
3. **web 手抄一份常量，加一道守卫测试对齐。** 零结构改动，但从此有两份真相，且「哪个是主」要靠人记。

## 选择

第二个，并把答案写进两处口径：

- **依赖账本按 manifest 分文件。** root 只放「所有包都要用」的工具（tsc、eslint、vitest）；`apps/web` 的账本单独一栏；`packages/core` 的账本继续拒绝一切 UI 库。白名单是硬编码的，加包必须手改——这就是它存在的意义。
- **浏览器拿契约只走子导出。** `import type` 擦除类型，常量走 `./browser`；`packages/core/package.json` 的 dependencies 一个字不改（子路径不是依赖）。

`./browser` 的边界不靠自觉：一条 eslint 规则禁止它 import `adapters/*`、`pipeline/*`、`observability/*` 与任何 `node:` 模块，`pnpm negative` 里有一个故意违规的负例证明这条规则真的会红。

## Consequences

- **前端不能 import core 的深层路径。** `@msa/core/dist/xxx` 这条路不存在（exports 只开放两个入口），所以「只是这一个函数」的借用在类型层面就不成立。
- **`apps/web` 的 build 依赖 core 的 build。** `pnpm -r` 的拓扑序负责这件事，`web:contract` 那一步再断言两边常量逐个相等——两道，因为前一道只保证「构建过」，不保证「一致」。
- **前端体积预算得以存在。** 只有「UI 依赖不许进 core」这一条成立，`apps/web/dist` 的 200 KB 上限才是一个关于 web 的断言，而不是关于整个仓库的猜测。
- **`packages/core` 的 public API 面变宽了一格。** 这是这条决定的真实代价：多一个入口意味着多一个向后兼容承诺。它只 re-export 领域里已经冻结的东西（状态、原因码、指标名、报告形状），所以那份承诺与 0.1.0 已有的承诺是同一份。
