import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

import type { Cassette, CassetteExchange, CassettePage, ExpectedRun } from "../../application/cassette.js";
import { appError } from "../../domain/errors.js";
import type { AppError } from "../../domain/errors.js";
import { err, ok } from "../../domain/result.js";
import type { Result } from "../../domain/result.js";

import { sha256Hex } from "../ids/hash.js";

/**
 * A cassette on disk, as four things a person can read:
 *
 * ```
 * <dir>/search.json          the question, when it was recorded, one entry per
 *                            provider exchange (url, status, body)
 * <dir>/pages.json           the manifest: url, status, type, charset, bytes, file
 * <dir>/pages/<sha>.html.gz  the page's raw HTML, gzipped, named by its URL digest
 * <dir>/expected.json        what the recording produced: documents and quotes
 * ```
 *
 * The pages are separate files rather than one blob because a cassette is meant
 * to be deleted from: dropping one `<sha>.html.gz` is how you ask "what happens
 * when a page goes missing", and the answer has to come from the replay. So a
 * manifest entry whose file is gone loads as a *missing* page, and the replay
 * fails on it the way a dead URL would — the eval measures the rate rather than
 * refusing to start.
 *
 * `expected.json` is the recording's own answer — canonical URL, offset and quote
 * digest per piece of evidence, no timestamps — so a replay is compared to it
 * without a clock in the comparison.
 */

const SEARCH_FILE = "search.json";
const PAGES_FILE = "pages.json";
const EXPECTED_FILE = "expected.json";
const PAGES_DIR = "pages";

interface SearchFile {
  readonly question: string;
  readonly recordedAt: number;
  readonly exchanges: Cassette["exchanges"];
}

interface PagesFile {
  readonly pages: readonly (Omit<CassettePage, "html"> & { readonly file: string })[];
}

/** One piece of evidence, as a replay must reproduce it: where, and what it said. */
export type { ExpectedEvidence, ExpectedRun } from "../../application/cassette.js";

/** The file name a page's HTML lives under. */
export function pageFileName(url: string): string {
  return `${sha256Hex(url)}.html.gz`;
}

function readJson<T>(path: string): Result<T, AppError> {
  try {
    return ok(JSON.parse(readFileSync(path, "utf8")) as T);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);

    return err(appError("E_STORE_NOT_FOUND", `cannot read ${path}: ${detail}`, { path }));
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

/**
 * A cassette directory. Reading gives back the recording plus the URLs whose page
 * file is gone; writing takes the recording and its expectation, so the two are
 * never out of step.
 */
export interface CassetteStore {
  load(): Result<Cassette, AppError>;
  loadExpected(): Result<ExpectedRun, AppError>;
  save(cassette: Cassette, expected: ExpectedRun): void;
}

export function openCassetteStore(dir: string): CassetteStore {
  return {
    load: () => readCassette(dir),
    loadExpected: () => readJson<ExpectedRun>(join(dir, EXPECTED_FILE)),
    save: (cassette, expected) => {
      writeCassette(dir, cassette, expected);
    },
  };
}

/**
 * The provider exchanges of a cassette, without demanding its pages.
 *
 * A search-only replay (S4-09's `fixture` source) needs the recorded bodies and
 * nothing else: requiring `pages.json` would turn "point it at a directory" into
 * "point it at a complete recording", and the search leg is a question a cassette
 * can answer on its own. Same file, same shape, one reader.
 */
export function loadSearchExchanges(dir: string): Result<readonly CassetteExchange[], AppError> {
  const search = readJson<SearchFile>(join(dir, SEARCH_FILE));

  return search.ok ? ok(search.value.exchanges) : search;
}

function readCassette(dir: string): Result<Cassette, AppError> {
  const search = readJson<SearchFile>(join(dir, SEARCH_FILE));

  if (!search.ok) {
    return search;
  }

  const manifest = readJson<PagesFile>(join(dir, PAGES_FILE));

  if (!manifest.ok) {
    return manifest;
  }

  const pages: CassettePage[] = [];
  const missing: string[] = [];

  for (const entry of manifest.value.pages) {
    const path = join(dir, PAGES_DIR, entry.file);

    if (!existsSync(path)) {
      missing.push(entry.url);
      continue;
    }

    pages.push({
      url: entry.url,
      status: entry.status,
      mediaType: entry.mediaType,
      charset: entry.charset,
      bytes: entry.bytes,
      html: gunzipSync(readFileSync(path)).toString("utf8"),
    });
  }

  return ok({
    question: search.value.question,
    recordedAt: search.value.recordedAt,
    exchanges: search.value.exchanges,
    pages,
    missing,
  });
}

function writeCassette(dir: string, cassette: Cassette, expected: ExpectedRun): void {
  mkdirSync(join(dir, PAGES_DIR), { recursive: true });

  const entries = cassette.pages.map((page) => {
    const file = pageFileName(page.url);

    writeFileSync(join(dir, PAGES_DIR, file), gzipSync(Buffer.from(page.html, "utf8")));

    return {
      url: page.url,
      status: page.status,
      mediaType: page.mediaType,
      charset: page.charset,
      bytes: page.bytes,
      file,
    };
  });

  writeJson(join(dir, SEARCH_FILE), {
    question: cassette.question,
    recordedAt: cassette.recordedAt,
    exchanges: cassette.exchanges,
  } satisfies SearchFile);
  writeJson(join(dir, PAGES_FILE), { pages: entries } satisfies PagesFile);
  writeJson(join(dir, EXPECTED_FILE), expected);
}
