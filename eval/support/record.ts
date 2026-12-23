import { existsSync } from "node:fs";
import { join } from "node:path";

import {
  CASSETTE_API_KEY,
  createBraveSearchPort,
  createCassetteCollector,
  createDeterministicRewriter,
  createMemoryEvidenceStore,
  createReadabilityExtractor,
  createUndiciFetchPort,
  expectedRunOf,
  fetchPage,
  openCassetteStore,
  recordRetrieval,
  recordingJsonFetch,
  sha256Hex,
} from "@msa/core";
import type { AppError, Cassette, Retrieval, RetrieveDeps, Result } from "@msa/core";
import { appError, ok, err } from "@msa/core";

import type { QuestionSpec } from "./regression.js";
import {
  corpusResolve,
  mirrorFetcher,
  readCorpus,
  scriptedSearch,
  startCorpusSite,
} from "./world.js";

/**
 * Recording one question against the local corpus.
 *
 * This is the offline driver of the same recorder the CLI uses for a live run:
 * real sockets, real fetch gates, real extraction, and `recordRetrieval` keeping
 * a copy of everything that came in. The only thing that differs from production
 * is the world — a loopback server serving authored pages, and a scripted
 * provider — because a cassette has to be reproducible and a real search index is
 * not.
 *
 * The politeness gate is deliberately absent here. The recorder's world is one
 * loopback host with four pages, so robots.txt and per-host spacing have nothing
 * to police; the fetch gate that decides *whether bytes are a page* still runs,
 * and that is the decision a cassette has to capture.
 */

export interface Recording {
  readonly cassette: Cassette;
  readonly retrieval: Retrieval;
}

export interface RecordingOptions {
  readonly corpusDir: string;
  readonly outDir: string;
  /** The instant the recording pretends to have happened. Defaults to now. */
  readonly now?: number;
}

export async function recordQuestion(
  spec: QuestionSpec,
  options: RecordingOptions,
): Promise<Result<Recording, AppError>> {
  const absent = spec.sources.filter(
    (slug) => !existsSync(join(options.corpusDir, `${slug}.html`)),
  );

  if (absent.length > 0) {
    return err(
      appError(
        "E_STORE_NOT_FOUND",
        `${spec.id} names pages the corpus does not have: ${absent.join(", ")}`,
        { path: options.corpusDir },
      ),
    );
  }

  const pages = readCorpus(options.corpusDir, spec.sources);
  const now = options.now ?? Date.now();
  const site = await startCorpusSite(pages);

  try {
    const collector = createCassetteCollector();
    // The port only resolves when a page redirects, and the corpus does not: a
    // target resolver that knows the canonical origin is all it needs.
    const port = createUndiciFetchPort({ resolve: corpusResolve() });

    const deps: RetrieveDeps = {
      rewriter: createDeterministicRewriter(),
      search: createBraveSearchPort({
        apiKey: CASSETTE_API_KEY,
        json: recordingJsonFetch(scriptedSearch(pages, now), collector),
      }),
      resolve: corpusResolve(),
      fetcher: mirrorFetcher(
        { fetch: (target, signal) => fetchPage(port, target, signal === undefined ? {} : { signal }) },
        site.port,
      ),
      extractor: createReadabilityExtractor(),
      store: createMemoryEvidenceStore(),
      clock: { now: () => now, sleep: () => Promise.resolve(false) },
      hash: sha256Hex,
    };

    const recorded = await recordRetrieval(spec.question, spec.queries, deps, collector);

    if (!recorded.ok) {
      return recorded;
    }

    const expected = expectedRunOf(recorded.value.retrieval, sha256Hex);

    openCassetteStore(options.outDir).save(recorded.value.cassette, expected);

    return ok(recorded.value);
  } finally {
    await site.close();
  }
}
