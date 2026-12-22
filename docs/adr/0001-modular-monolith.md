# 模块化单体：一个 core，CLI 与 HTTP 共用

v0.1.0 要在本机（无 Docker、无外部数据库）跑得起来，同时又要能流式输出研究过程给调用方。我们决定采用单进程模块化单体：pnpm workspace 下的 `apps/api`（HTTP + SSE）、`apps/cli`，业务全部落在 `packages/core`；`core` 只依赖自身定义的端口，不依赖 Fastify 或任何 CLI 库。容器化只写 Dockerfile 并在 CI 里 build + smoke，不作为 0.1.0 验收项。

## Considered Options

- **分布式 worker + 队列**：0.1.0 没有真实并发压力，多出来的调度、序列化、部署成本全是净负担；但它约束了并发模型，等并发变成真问题时需要新增 ADR 来 supersede 本决策。
- **纯库（无服务入口）**：交付形态最省，但"研究过程可观测"要求调用方能看到 Step 级流式进度，纯库把这件事推给使用者。
- **一个 app 同时含 CLI 与 HTTP 入口**：省一个包，但会让进程生命周期、日志字段、错误退出码三件事纠缠在一起。

## Consequences

- 单 Run 之外的横向扩展能力在 0.1.0 不存在，`apps/api` 内的并发是进程内调度，重启即失去内存中的调度状态。
- 由于 `core` 只依赖端口，后续把编排搬到独立 worker 时，改动集中在 adapter 层而非领域逻辑；这一点是选本方案的主要理由。
- CLI 与 API 共用 `core` 意味着两者的错误语义必须统一到同一套错误码，不能各写各的。
