## Agent skills

### Issue tracker

Issues live in this repo's GitHub Issues (`mr-cwq/multi_search_agent`), driven by the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Five canonical triage roles, each label string equal to its role name: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` plus `docs/adr/` at the repo root. See `docs/agents/domain.md`.

## Build and verify

- `pnpm install` — requires Node `>=22.23.0`. The gate is `engineStrict: true` in `pnpm-workspace.yaml`; `.npmrc engine-strict=true` alone only produces a warning on pnpm 12.
- `pnpm build` — `pnpm -r` in topological order. Apps run `tsc -p tsconfig.build.json`; `packages/core` runs `tsc -b tsconfig.build.json`, a project-reference graph with one composite project per layer (`packages/core/<layer>.tsconfig.json`), so a layer importing upward fails the build with `TS6307`. Packages resolve `@msa/core` through its `exports` to `packages/core/dist`.
- `pnpm typecheck` — one root `tsconfig.json` whose `paths` point at `src`, so it works without a prior build. It checks types but not layer direction; the build does.
- `pnpm lint` — ESLint flat config with type-aware rules via `projectService`, plus the per-layer `no-restricted-imports` rules that encode docs/adr/0003.
- `pnpm test` — behaviour tests. Run `pnpm build` first: the CLI test spawns `apps/cli/dist/index.js`.
- `pnpm negative` — guard suite: strictness fixture, package contract and dependency whitelist, no-throw scan, and the boundary probes that actually run `eslint` and `tsc -b` on a deliberately illegal import. Needs a prior `pnpm build` for the deep-import check.
- `pnpm audit` — production dependencies only.

## Data

- The run database is SQLite (`better-sqlite3`), created and upgraded by `msa db migrate` (default `./.msa/msa.sqlite`, override with `--db`). Migrations are code constants in `packages/core/src/adapters/sqlite/migrations.ts`, **append-only**: each applied migration's SQL is hashed into `schema_migrations`, and editing an applied one makes migration fail with `E_STORE_CONFLICT` instead of quietly diverging.
- Writes are event-first inside one `BEGIN IMMEDIATE` transaction; `runs`/`steps` are a materialised projection of `run_events`. `projectEvent` remains the only judge of what a log means, so both stores reject the same illegal transitions.

## Toolchain pins

- **TypeScript is pinned to 5.9.3, not the latest (7.x).** `typescript-eslint@8` declares a peer range of `typescript <6.1.0`, so TS 7 cannot be linted with type information. Revisit when typescript-eslint supports it.
- Dependencies are a reviewed list: `test/guards/package-contract.test.ts` fails when a package appears that is not in the whitelist declared there.

