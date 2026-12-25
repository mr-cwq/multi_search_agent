# Runbook

What to do when this thing is running, and what to do when it is not. Every command
here is one that exists: the point of a runbook is that an operator under pressure
does not have to read the source to find out which verb to type.

The four verbs that matter: **start**, **watch**, **rescue**, **clean up**.

---

## 0. Before anything: the database

The run log is a SQLite file (`<data-dir>/msa.sqlite`, default `.msa/msa.sqlite`).
It is created and upgraded by one command, and nothing else creates it:

```sh
pnpm msa db migrate                 # or: node apps/cli/dist/index.js db migrate
pnpm msa db migrate --db /data/msa.sqlite
```

- Idempotent. Running it twice is one no-op transaction.
- **Every other command needs it.** Without the tables the CLI fails at its first
  statement and the API answers 500s for every route.
- Migrations are append-only: each applied migration's SQL is hashed into
  `schema_migrations`, and editing one that already ran fails with
  `E_STORE_CONFLICT` rather than quietly diverging. To change the schema, add a
  migration; never edit one.
- A database written by a newer build answers `E_STORE_SCHEMA_TOO_NEW`. That is not
  a bug to work around — upgrade the binary.

---

## 1. Start

### The CLI, one run, in the foreground

```sh
export MSA_API_KEY=…            # the search key
export MSA_LLM_API_KEY=…        # the model key
pnpm msa run start --question "how does sqlite fts5 rank a match"
```

The first line on stdout is `run <id>`, written before any work starts, so there is
always an id to inspect while it is still running. Everything after it is the run's
own log.

Exit codes are the run's verdict, not the process's mood:

| code | meaning |
| --- | --- |
| 0 | the run succeeded — a `degraded` run is a success (ADR-0012) |
| 1 | the run failed, or no report exists, or the program hit an unexpected error |
| 2 | the input was refused before a run started |
| 3 | the budget could not pay for the next step |
| 4 | the run was cancelled |
| 5 | a source refused us (robots.txt, size, media type) |

### The API, as a reader

```sh
node apps/api/dist/index.js            # or: pnpm --filter @msa/api start
```

- It reads the database the CLI writes and schedules nothing (ADR-0008). Whatever it
  says is what the file says, including "nothing yet".
- `PORT` (default 3000) and `HOST` (default `127.0.0.1`). **`HOST` defaults to
  loopback on purpose** — on a workstation this answers the CLI's own questions, and
  a service that listened on every interface by accident is a service somebody else
  can read. A container sets `HOST=0.0.0.0`; the port map is what publishes it.
- Routes: `GET /healthz`, `GET /metrics`, `GET /runs`, `GET /runs/:id`,
  `GET /runs/:id/report`, `GET /runs/:id/events` (SSE).

### In a container

```sh
docker build -t msa:local .
docker run --rm -p 3000:3000 -v msa-data:/data msa:local
docker inspect --format '{{.State.Health.Status}}' <container>   # until "healthy"
```

The image runs as the base image's `node` user, not root, its only writable path is
`/data` (`MSA_DATA_DIR`), and it carries a `HEALTHCHECK` that asks its own
`/healthz`. The entrypoint migrates before it serves, because an API that starts
against an empty file looks healthy for exactly as long as nobody asks it anything.

---

## 2. Watch

```sh
pnpm msa metrics                       # every run's metrics, Prometheus text
curl -s localhost:3000/metrics         # the same fold over HTTP (ADR-0023)
pnpm msa inspect <run-id>              # status, event timeline, and what failed
pnpm msa run report <run-id>           # the report the gate published, as Markdown
```

Two read surfaces, one fold: `msa metrics` and `/metrics` print the same bytes, so a
number that disagrees between them is a bug rather than a difference of opinion. Feed
either to `promtool check metrics` when in doubt.

---

## 3. Rescue: a run that stopped

`inspect` is the first thing to run. Its last block is `failures`: one line per
failed step, or `failures none`.

```
failures 1
  retrieve kind=transient attempts=3 first_failed=2026-01-02T03:04:05.000Z code=E_SEARCH_TIMEOUT detail=-
```

- `kind` is the failure's class (a `transient` one is worth retrying; a `permanent`
  one is not).
- `attempts` is how many times that step was tried; `first_failed` is the **first**
  failure, not the last — the first is the event to open.
- `detail` has already been through `scrubText` and location masking, so a page URL
  never reaches a ticket. `-` means there was nothing to say.

Then decide:

```sh
pnpm msa run resume <run-id>            # continue where the log stopped
pnpm msa run resume <run-id> --stale-after 0   # I watched the process die
```

`resume` refuses a finished run (`E_STORE_CONFLICT`) and refuses a log that moved a
moment ago, because a log that is still growing belongs to a live process. The
default wait is 30 s; `--stale-after 0` is the "I watched it die" form. What it will
not do is guess: a reclaimed step whose partial output cannot be trusted is reopened
and re-run from the start of that step.

If the log itself has to leave the machine:

```sh
pnpm msa export <run-id>                # JSONL on stdout
pnpm msa export <run-id> --out run.jsonl
```

Every line is scrubbed by the same rules the logger uses, and `detail` additionally
loses its addresses. A run id nobody created answers `E_STORE_NOT_FOUND` and writes
no half file.

### When the failures are everywhere

- **`E_SEARCH_QUOTA` / `E_SEARCH_FAILED` on every query** — the key, or the plan.
  `pnpm msa search --query "anything"` isolates the search leg from everything else.
- **`E_LLM_RATE_LIMIT` / `E_LLM_TIMEOUT` on every step** — the model key or the
  endpoint. The endpoint is `baseUrl` in `msa.config.json`, or `--base-url`; a proxy
  that answers HTML instead of JSON shows up here.
- **`circuit_open` in `run.degraded`** — three consecutive transport failures inside
  one run opened the search circuit for the rest of it (ADR: the circuit is per run,
  never persisted). A new run starts with a closed circuit; if the next run opens it
  again, the source is down, not the code.
- **`E_BUDGET_EXCEEDED` (exit 3)** — the run stopped because it could not pay for the
  next step. Raise `--budget-usd`, or read `run.metrics` to see where the money went.

---

## 4. Clean up

Nothing in this build writes **whole** provider or page bodies to disk unless you ask
for a cassette. There is **no `DEBUG_CAPTURE` switch**, and that is deliberate rather
than an oversight: the plan for it existed (S0's safety list), and it was dropped
because a debug switch that dumps full responses is a switch that gets left on in
production and turns the data directory into an unredacted copy of the web. What the
database does hold is the step's own outputs — the evidence excerpts the pipeline
actually used, which have already been through the untrusted-content boundary — and
the events. The equivalent of a debug capture, when a recording is genuinely needed,
is a cassette, which is written where you say and carries the same bodies
deliberately:

```sh
pnpm msa eval record --question "…" --out /tmp/cassette   # writes the recording
rm -rf /tmp/cassette                                     # and this is the clean-up
```

What actually accumulates, and what to remove:

| path | what it is | how to clean |
| --- | --- | --- |
| `<data-dir>/msa.sqlite` (+ `-wal`, `-shm`) | the run log, its outputs and its evidence | `rm -rf .msa` when the history is no longer wanted |
| `--out <dir>` from `eval record` | a cassette: provider bodies and page bytes | `rm -rf <dir>` |
| `coverage/` | instrumented copies of the source | `rm -rf coverage` |
| `**/dist` | compiled output | `rm -rf packages/*/dist apps/*/dist` |

The WAL files belong to the database and are not garbage: deleting `msa.sqlite-wal`
under a running process loses committed transactions. Stop the process first, or let
SQLite checkpoint on close — both the CLI and the API close their connections on
`SIGINT`/`SIGTERM` for exactly this reason.

---

## 5. Verify the machine still behaves

```sh
pnpm gate:s5        # the whole stage gate, nineteen steps (S0–S4 plus the three web steps)
pnpm test:load      # ten runs at once, RSS ceiling, no leaked handle
pnpm negative       # the guards, each proving it can still go red
pnpm test:secrets   # no key-shaped string in the tree or the build output
```

`gate:s5` is the one that has to be green before a release; the other three exist so a
single failure names itself. `test:secrets` reads `git ls-files` **and** every `dist/`,
because those are two different ways a string reaches the public: a commit and a
package.
