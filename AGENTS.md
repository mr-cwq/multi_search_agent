## Agent skills

### Issue tracker

Issues live in this repo's GitHub Issues (`mr-cwq/multi_search_agent`), driven by the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Five canonical triage roles, each label string equal to its role name: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` plus `docs/adr/` at the repo root. See `docs/agents/domain.md`.

## Build and verify

- `pnpm install` — requires Node `>=22.23.0`. The gate is `engineStrict: true` in `pnpm-workspace.yaml`; `.npmrc engine-strict=true` alone only produces a warning on pnpm 12.
- `pnpm build` — `tsc -p tsconfig.build.json` per package, run topologically by `pnpm -r`. Packages resolve `@msa/core` through its `exports` to `packages/core/dist`, so core must be built first; the `-r` order guarantees it.
- `pnpm typecheck` — one root `tsconfig.json` whose `paths` point at `src`, so it works without a prior build.
- `pnpm lint` — ESLint flat config with type-aware rules via `projectService`.
- `pnpm test` — behaviour tests. Run `pnpm build` first: the CLI test spawns `apps/cli/dist/index.js`.
- `pnpm negative` — guard suite: strictness fixture, package contract, dependency whitelist.
- `pnpm audit` — production dependencies only.

## Toolchain pins

- **TypeScript is pinned to 5.9.3, not the latest (7.x).** `typescript-eslint@8` declares a peer range of `typescript <6.1.0`, so TS 7 cannot be linted with type information. Revisit when typescript-eslint supports it.
- Dependencies are a reviewed list: `test/guards/package-contract.test.ts` fails when a package appears that is not in the whitelist declared there.

