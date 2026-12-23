# The eval area

Ten questions, each with a recorded run, replayed through the production pipeline —
plus the live suite that asserts the same floors against the real web.

```
eval/
  regression.json        the set: id, question, kind, floors, sources
  corpus/*.html          the pages the recordings were made from
  cassettes/<id>/        one recording per question (see below)
  support/               the world, the reader, the replay rig, the recorder,
                         the floors, the overlap, the latency sampler
  eval.test.ts           the set, replayed and judged
  overlap.test.ts        the run-to-run ratio, and why replay cannot decide it
  latency.test.ts        one page, twenty samples, p95
  live.test.ts           the same floors against the open web (needs a key)
  record.test.ts         record → replay reproducibility
  seed.test.ts           writes cassettes/ (only with MSA_SEED=1)
```

```
pnpm test:eval         # replay all ten questions and judge them; no key, no network
pnpm test:live         # the same floors against the open web; needs MSA_API_KEY
pnpm eval:seed         # re-record all ten into eval/cassettes/
```

`pnpm test:eval` is a step of `gate:s1`; `pnpm test:live` is a step of
`gate:s1:live` and of nothing else. `vitest.live.config.ts` owns the live suite and
`vitest.eval.config.ts` excludes it, so the keyless gate can never accidentally run
the one suite that spends a provider quota.

The live suite judges three questions by default, because each one costs several
provider calls and a nightly that trips the rate limit gets muted.
`MSA_LIVE_QUESTIONS=all` widens it to the whole set.

## What a cassette is

```
<id>/search.json           the question, recordedAt, one entry per provider exchange
<id>/pages.json            the manifest: url, status, type, charset, bytes, file
<id>/pages/<sha>.html.gz   the page's raw HTML, named by the SHA-256 of its URL
<id>/expected.json         what the recording produced: documents and quote digests
```

Raw HTML, not extracted text: a replay feeds the bytes back into the real
`Readability` extractor, so a change in the extractor shows up as drift instead of
passing unnoticed. The provider body is kept verbatim for the same reason — a
replay goes through `createBraveSearchPort`, so Brave's field names are still
exercised.

Each cassette is self-contained and readable with `jq` and `zcat`. Deleting one
`pages/*.html.gz` is a supported state: the file loads, the page is reported as
missing, and the question fails on `minFetchSuccessRate` instead of the eval
refusing to start. That is how the fetch-rate floor is proven to be load-bearing.

## Why replay is exact

Three things are pinned so that a replay is a fixed point:

- **The clock.** `recordedAt` is stored, and replay freezes the clock there.
  Selection weighs a page's age, so without this the same cassette would rank
  differently a month later and report a regression that never happened.
- **The URLs.** The corpus is served on loopback under the fake origin
  `http://corpus.eval`, and the recorder relabels every page it keeps. Document
  identity is therefore stable across machines and ports.
- **The dates.** `FIXED_NOW` in `support/world.ts` is the instant every recording
  pretends to have happened, so re-seeding is byte-identical.

Replay opens no socket and reads no key. `replayResolve()` answers every URL with
a documentation address (TEST-NET-3) and `replayFetcher()` serves from the
cassette, which is why the SSRF gate is not run in replay: there is nothing to
dial and nothing to protect. `eval.test.ts` proves the no-network property with a
live corpus site that must stay silent and a `fetch` that throws.

## The set

`regression.json` holds ten questions across six kinds — fact, multi-hop, recency,
chinese, english, robots-sensitive — each with four sources, a `queries` list,
`minEvidence` 8, `minFetchSuccessRate` 0.8 and `maxAvgPageBytes` 2 MiB.

`queries` is the set's stand-in for a plan. `retrieve` follows it verbatim and in
order, and never asks the deterministic rewriter, so the replay exercises the path
a planned run takes rather than the fallback (ADR-0011). It is required, not
optional: a question that omitted it would still replay — through the rewriter —
and would silently stop measuring the plan while still reporting a pass. The
queries are also what a cassette is keyed by (`search.json` indexes provider
exchanges by request URL, `q=` included), which is why editing one means
re-recording that question instead of editing a file.

A question may lower `minEvidence` only with a `why`; `parseRegression` refuses a
lowered floor that does not explain itself, because a quietly lowered bar is
exactly the drift the set exists to catch.

Every question is judged on five things: the evidence floor, at least three
distinct documents, the fetch success rate, the average page size, and — beyond
the ticket's four — whether the replay reproduces the recording's own evidence,
compared as `url | offset | sha256(quote)`.

That last rule is why a pipeline change means re-recording: the set measures
agreement with a recording, not just volume. When behaviour is *meant* to change,
run `pnpm eval:seed`, read the diff in `expected.json`, and commit both.

## The two numbers a replay cannot decide

**Run-to-run overlap.** Two live runs of one question will find mostly the same
passages; how many is a property of the web. In replay the same ratio is 1.0 by
construction — a cassette is deterministic — so asserting it would measure the
fixture and call it the pipeline. `overlapReport` therefore prints
`run-to-run overlap: skipped (replay)` under `gate:s1` and the ratio under
`gate:s1:live`, where the 70% floor is asserted. The silence is the point: a pass
that was never evaluated must not look like a pass that was.

**Latency.** `latency.test.ts` fetches one page from a local fixture site twenty
times, in series, and takes the p95 by nearest rank (so 20 samples make the 19th
smallest). A local site rather than a real one because the number a gate needs is
what the *pipeline* adds; the internet's own latency would arrive as a
thousands-of-milliseconds noise floor wide enough to hide any regression. Serial
because the politeness gate would serialise anyway. The floor is 4 s per page and
the raw samples are printed on every run, passing or failing.

## Live

`gate:s1:live` runs the same four floors — evidence, three documents, fetch rate,
average page size — against pages nobody recorded, and asserts that two runs *now*
still share at least 70% of their passages. It needs `MSA_API_KEY`, and it refuses
to start without one rather than skipping: a live gate that reports green having
asserted nothing is worse than no gate.

It deliberately does *not* compare against `expected.json`. A recording is one
afternoon's answer; a live page edited since then is not a regression, and a suite
that went red whenever the web moved would be switched off within a week. That is
what the replay is for.

It lives in `.github/workflows/nightly.yml`, not in `ci.yml`: a fork has no secret,
and somebody else's front page should not be able to block a pull request.

## The corpus

Eight authored pages (`corpus/*.html`) about sqlite full-text search, write-ahead
logging, `node:sqlite`, `undici` pooling, article extraction, robots.txt, Chinese
segmentation and offset-anchored evidence. Authored rather than captured: a public
repository re-serving real articles would be a copyright, link-rot and privacy
problem at once, and what this set has to prove is that the pipeline still reads a
page and still finds the same passages.

Each page carries a masthead, navigation and footer that the extractor must skip,
and three paragraphs of at least 200 characters. Six pages carry a `page_age` in
their recorded hit and two do not, so both the dated and the undated selection
paths run.

## Recording something else

`pnpm eval:seed` records the corpus, offline and reproducibly. To record a real
run — a real provider, real sockets, robots.txt and politeness included — use the
CLI:

```
MSA_API_KEY=… pnpm msa eval record --question "…" --out eval/cassettes/<id>
```

It prints the document, passage and fetch counts and writes the same four files.
A cassette made this way will not replay inside the set's thresholds unless it is
added to `regression.json` with floors that fit it, and it will drift as the real
pages change — which is why the committed set is the authored corpus.

## Adding a question

1. Add the page(s) to `corpus/`, if the existing eight do not cover the topic.
2. Add an entry to `regression.json` with its `queries`, `sources` and floors.
3. `pnpm eval:seed` — this writes `cassettes/<id>/` and prints the counts.
4. `pnpm test:eval` — every question, including the new one, must pass.
