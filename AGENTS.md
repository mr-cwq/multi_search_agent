## Agent skills

### Issue tracker

Issues live in this repo's GitHub Issues (`mr-cwq/multi_search_agent`), driven by the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Five canonical triage roles, each label string equal to its role name: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` plus `docs/adr/` at the repo root. See `docs/agents/domain.md`.

## Build and verify

- `pnpm install` — requires Node `>=22.23.0`. The gate is `engineStrict: true` in `pnpm-workspace.yaml`; `.npmrc engine-strict=true` alone only produces a warning on pnpm 12.
- `pnpm build` — `pnpm -r` in topological order. Apps run `tsc -p tsconfig.build.json`; `packages/core` runs `tsc -b tsconfig.build.json`, a project-reference graph with one composite project per layer (`packages/core/<layer>.tsconfig.json`), so a layer importing upward fails the build with `TS6307`. Packages resolve `@msa/core` through its `exports` to `packages/core/dist`. `apps/web` runs `vite build` and then `scripts/assert-web-build.mjs`, which fails the build if `dist/index.html` references anything outside `/ui/assets/`, references a file that was not emitted, or carries an inline script or style the CSP would refuse.
- `pnpm typecheck` — two `tsc` runs: the root `tsconfig.json` (whose `paths` point at `src`, so it works without a prior build) and `apps/web/tsconfig.json`. It checks types but not layer direction; the build does.
- `pnpm lint` — ESLint flat config with type-aware rules via `projectService`, plus the per-layer `no-restricted-imports` rules that encode docs/adr/0003.
- `pnpm web:unit` / `pnpm web:build` / `pnpm web:contract` / `pnpm dev:web` — the web face. `web:unit` runs `apps/web/vitest.config.ts` (happy-dom; the config lives in the package so `@vitejs/plugin-react` resolves from `apps/web/node_modules`), `web:build` compiles `apps/web/dist` and asserts its shape, `dev:web` starts Vite with a proxy to `:3000`. **The mount is `/ui/` in development too** (`vite.config.ts` sets one `base`, and `apps/web/src/router.ts` names the same string as a literal; `test/router.test.ts` reads the config and fails if they drift), so the dev URL is `http://localhost:5173/ui/` and a deep link behaves there exactly as it does behind `@fastify/static`. The root `vitest.config.ts` does not reach `.tsx`, so component tests run only here — there is no coverage threshold on them, by docs/adr/0025.
- `pnpm web:contract` — `test/web-contract/` in node: it imports both of core's entries and asserts that `@msa/core/browser` is the *same objects* the barrel exports, that `apps/web/src` and `apps/web/test` import neither the barrel nor a deep path, and that `exports["./browser"]` names two files the build wrote. It needs a prior `pnpm build`: it resolves `./browser` through `exports` to `dist`. `web:unit` also imports the sub-export, so it needs the build too.
- `pnpm test` — behaviour tests. Run `pnpm build` first: the CLI test spawns `apps/cli/dist/index.js`. Without `--coverage`, so a single-file run is usable (`pnpm exec vitest run <file>`).
- `pnpm test:coverage` — the same suite with coverage thresholds from `vitest.config.ts` (only `packages/core` is instrumented; the CLI and API run as spawned processes, which an in-process provider cannot see).
- `pnpm negative` — guard suite: strictness fixture, package contract and dependency whitelist, no-throw scan, and the boundary probes that actually run `eslint` and `tsc -b` on a deliberately illegal import. Needs a prior `pnpm build` for the deep-import check.
- `pnpm test:eval` — the regression set (`eval/`): ten questions replayed from cassettes, plus the latency and overlap cases. Needs no key and opens no socket; `vitest.eval.config.ts` owns it.
- `pnpm test:live` — the same floors against the open web, plus a two-run overlap floor. Needs `MSA_API_KEY` and opens sockets; `vitest.live.config.ts` owns it, and it is excluded from the eval config so no keyless gate can pick it up. Three questions by default, `MSA_LIVE_QUESTIONS=all` for the whole set.
- `pnpm test:run` / `pnpm test:report` / `pnpm test:claims` — three root-level suites with their own configs, deliberately outside `pnpm test` (`vitest.config.ts` only includes `apps/*/test`, `packages/*/test` and `test/guards`), each answering a different question: the orchestration loop, ten questions to a report, and the support gate's reason codes. All three are keyless and socket-free.
- `pnpm gate:s0` / `gate:s1` / `gate:s1:live` / `gate:s2` / `gate:s2:live` / `gate:s3` / `gate:s4` / `gate:s5` / `gate:s6` / `gate:s7` — the stage exit gates, and the only definition of them: `scripts/gate-steps.json` declares a list of `{gate, extends?, requires?, steps[]}`, and `scripts/gate.mjs <gate>` flattens the chain. `gate:s1` extends `gate:s0` and inserts `eval` before `audit`; `gate:s2` extends `gate:s1` and adds `run` and `report`; `gate:s3` extends `gate:s2` and adds `claims`; `gate:s4` extends `gate:s3` and adds `metrics`, `inspect`, `resilience`, `configswap`, `load` and `secrets`; `gate:s5` extends `gate:s4` and adds `web:build`, `web:contract` and `web:unit` — so every S4 step runs before any web step, which is what makes "the page let a backend capability regress" a red build. `gate:s6` extends `gate:s5` and adds `web:xss` and `web:a11y`; `gate:s7` extends `gate:s6` and adds `web:e2e`, twenty-two steps in all — the built page loaded once in a browser against a fixture database, with nothing outside `127.0.0.1` reachable. `gate:s4`'s step list is frozen (docs/adr/0027). The two `:live` gates add a step that needs `MSA_API_KEY` / `MSA_LLM_API_KEY` and declare it in `requires` — without the variable the gate exits 2 and names it rather than skipping to green. There is no `gate:s3:live` (the claims suite has nothing live to assert) and no `gate:s4:live` / `gate:s5:live` / `gate:s6:live` / `gate:s7:live` (nothing those stages added needs a key). `web:e2e` needs a browser that `pnpm install` does not fetch: run `pnpm --filter @msa/web exec playwright install chromium` once per machine, and CI caches it outside the workspace at `runner.temp/pw-browsers` so no in-tree tool scans half a gigabyte of third-party JavaScript. CI runs `gate:s7` (one `gate` job, ubuntu + windows) and `.github/workflows/nightly.yml` runs the two live gates from secrets plus an image job that probes `/healthz`, `/metrics` and `/ui`. Neither workflow re-lists the steps; `test/guards/gate.test.ts` fails if the steps file, the package scripts and either workflow drift apart. `build` precedes the suites because they spawn the built CLI and because `web:unit`/`web:contract` read `packages/core/dist` and `apps/web/dist`.
- `pnpm audit` — production dependencies only.

## Data

- `GET /metrics` is Prometheus text and `GET /ui/metrics` is the *same fold* as JSON (`{build, families, counters, histograms}`, ADR-0028); `apps/api/test/metrics-json.test.ts` parses the text and fails if the two family sets drift. `/ui/metrics` is a read face, so it is `no-store` and GET-only — which is also why the metrics *page* lives at `/ui/signals` rather than there.

- The run database is SQLite (`better-sqlite3`), created and upgraded by `msa db migrate` (default `./.msa/msa.sqlite`, override with `--db`). Migrations are code constants in `packages/core/src/adapters/sqlite/migrations.ts`, **append-only**: each applied migration's SQL is hashed into `schema_migrations`, and editing an applied one makes migration fail with `E_STORE_CONFLICT` instead of quietly diverging.
- Writes are event-first inside one `BEGIN IMMEDIATE` transaction; `runs`/`steps` are a materialised projection of `run_events`. `projectEvent` remains the only judge of what a log means, so both stores reject the same illegal transitions.

## Toolchain pins

- **TypeScript is pinned to 5.9.3, not the latest (7.x).** `typescript-eslint@8` declares a peer range of `typescript <6.1.0`, so TS 7 cannot be linted with type information. Revisit when typescript-eslint supports it.
- Dependencies are a reviewed list: `test/guards/package-contract.test.ts` fails when a package appears that is not in the whitelist declared there.

