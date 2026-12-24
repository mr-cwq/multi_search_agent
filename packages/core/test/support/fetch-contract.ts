import assert from "node:assert/strict";

import { describe, it } from "vitest";

import { DEFAULT_FETCH_POLICY, fetchPage } from "../../src/application/fetch-page.js";
import { fetchSkipOf } from "../../src/domain/fetch-skip.js";
import type { AppError, AppErrorCode } from "../../src/domain/errors.js";
import type { Result } from "../../src/domain/result.js";
import type { FetchPort, FetchTarget } from "../../src/ports/fetch.js";

/**
 * The FetchPort contract, as data rather than as one adapter's test file.
 *
 * The scripted fake and the local `node:http` site both run these cases, which
 * is what makes the port the asset: the gates in `application` must behave the
 * same whether the bytes came from a socket or from a script, and an adapter
 * that cannot produce these outcomes is not an adapter yet.
 *
 * The routes and the sentences are shared with the fake and the site on
 * purpose — the words are the constant, and the bytes are the part under test.
 */

export const FIXTURE = {
  page: "/page",
  huge: "/huge",
  pdf: "/pdf",
  noType: "/no-type",
  gbk: "/gbk",
  shiftJis: "/shift-jis",
  big5: "/big5",
  bogusCharset: "/bogus",
  missing: "/missing",
  slow: "/slow",
  /** Served with an encoding no FetchPort has to understand. */
  zstd: "/zstd",
} as const;

export const SENTENCES = {
  page: "The quarterly figure is 42 cents per share.",
  gbk: "季度营收增长百分之四十二。",
  shiftJis: "第4四半期の売上は42パーセント増加した。",
  big5: "本季營收成長百分之四十二。",
  bogusCharset: "A page that names an encoding nobody has.",
} as const;

/** The oversized page expands to this many decoded bytes. */
export const HUGE_DECODED_BYTES = 48 * 1024 * 1024;

export interface FetchHarness {
  readonly port: FetchPort;
  /** A target for one fixture route, pointing at wherever this harness lives. */
  target(path: string): FetchTarget;
  /** Decoded bytes the source was made to hand out, across the case. */
  pulled(): number;
  /** Responses released without being read to the end. */
  discarded(): number;
  close(): Promise<void>;
}

export interface FetchContractCase {
  readonly name: string;
  run(harness: FetchHarness): Promise<void>;
}

function expectErr<T>(result: Result<T, AppError>, code: AppErrorCode, what: string): AppError {
  if (result.ok) {
    assert.fail(`${what}: expected ${code}, got a page`);
  }

  assert.equal(result.error.code, code, `${what}: wrong code (${result.error.message})`);

  return result.error;
}

export const FETCH_CONTRACT_CASES: readonly FetchContractCase[] = [
  {
    name: "reads a page into text and says what it was",
    async run(harness) {
      const page = await fetchPage(harness.port, harness.target(FIXTURE.page));

      if (!page.ok) {
        assert.fail(`expected a page, got ${page.error.code} (${page.error.message})`);
      }

      assert.equal(page.value.status, 200);
      assert.equal(page.value.mediaType, "text/html");
      assert.equal(page.value.charset, "utf-8");
      assert.ok(page.value.text.includes(SENTENCES.page), "the sentence survived the trip");
      assert.ok(page.value.bytes > 0, "the size is the bytes, not the characters");
    },
  },
  {
    name: "stops a body that grows past the cap, long before it is whole",
    async run(harness) {
      const result = await fetchPage(harness.port, harness.target(FIXTURE.huge));
      const error = expectErr(result, "E_FETCH_TOO_LARGE", "oversized page");

      assert.equal(error.details?.["reason"], "too_large");
      assert.equal(error.details?.["limit"], String(DEFAULT_FETCH_POLICY.maxBytes));
      assert.ok(
        harness.pulled() <= DEFAULT_FETCH_POLICY.maxBytes + 1024 * 1024,
        `read ${String(harness.pulled())} of ${String(HUGE_DECODED_BYTES)} bytes: the bomb was not defused`,
      );
      assert.ok(harness.discarded() >= 1, "the connection was released");
      assert.equal(fetchSkipOf(error)?.reason, "too_large", "and it is recorded as a skip");
    },
  },
  {
    name: "refuses a type it cannot read, without reading it",
    async run(harness) {
      const result = await fetchPage(harness.port, harness.target(FIXTURE.pdf));
      const error = expectErr(result, "E_FETCH_BLOCKED", "pdf");

      assert.equal(error.details?.["reason"], "unsupported_type");
      assert.equal(error.details?.["content_type"], "application/pdf");
      assert.equal(error.details?.["target"], harness.target(FIXTURE.pdf).url);
      assert.equal(harness.pulled(), 0, "not one byte of a PDF was read");
      assert.ok(harness.discarded() >= 1, "the connection was released");
    },
  },
  {
    name: "refuses a response that does not say what it is",
    async run(harness) {
      const error = expectErr(
        await fetchPage(harness.port, harness.target(FIXTURE.noType)),
        "E_FETCH_BLOCKED",
        "no content-type",
      );

      assert.equal(error.details?.["reason"], "unsupported_type");
      assert.equal(error.details?.["content_type"], "missing");
    },
  },
  {
    name: "decodes a page that is not utf-8, using the encoding it declares",
    async run(harness) {
      const latin = [
        { path: FIXTURE.gbk, sentence: SENTENCES.gbk, charset: "gbk" },
        { path: FIXTURE.shiftJis, sentence: SENTENCES.shiftJis, charset: "shift_jis" },
        { path: FIXTURE.big5, sentence: SENTENCES.big5, charset: "big5" },
      ];

      for (const { path, sentence, charset } of latin) {
        const page = await fetchPage(harness.port, harness.target(path));

        if (!page.ok) {
          assert.fail(`${path}: expected a page, got ${page.error.code}`);
        }

        assert.ok(page.value.text.includes(sentence), `${path}: the sentence is readable`);
        assert.equal(page.value.charset, charset, `${path}: decoded as declared`);
      }
    },
  },
  {
    name: "falls back to utf-8 when the page names an encoding nobody has",
    async run(harness) {
      const page = await fetchPage(harness.port, harness.target(FIXTURE.bogusCharset));

      if (!page.ok) {
        assert.fail(`expected a page, got ${page.error.code} (${page.error.message})`);
      }

      assert.equal(page.value.charset, "utf-8");
      assert.ok(page.value.text.includes(SENTENCES.bogusCharset), "a bad declaration is not a failed fetch");
    },
  },
  {
    name: "refuses an error page rather than storing its complaint as a document",
    async run(harness) {
      const error = expectErr(
        await fetchPage(harness.port, harness.target(FIXTURE.missing)),
        "E_FETCH_FAILED",
        "404",
      );

      assert.equal(error.details?.["reason"], "http_error");
      assert.equal(error.details?.["status"], "404");
      assert.equal(harness.pulled(), 0, "the complaint was not read as content");
      assert.equal(fetchSkipOf(error)?.reason, "http_error", "and it is recorded as a skip");
    },
  },
  {
    name: "gives up on a page that takes longer than the deadline",
    async run(harness) {
      const started = Date.now();
      const error = expectErr(
        await fetchPage(harness.port, harness.target(FIXTURE.slow), { timeoutMs: 250 }),
        "E_FETCH_TIMEOUT",
        "slow page",
      );

      assert.equal(error.details?.["reason"], "timeout");
      assert.equal(error.details?.["timeout_ms"], "250");
      assert.ok(Date.now() - started < 5000, "the deadline is what ended it");
      assert.equal(fetchSkipOf(error)?.reason, "timeout");
    },
  },
  {
    name: "stops reading when the caller cancels, and does not call it a skip",
    async run(harness) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 50);

      try {
        const error = expectErr(
          await fetchPage(harness.port, harness.target(FIXTURE.slow), { signal: controller.signal }),
          "E_CANCELLED",
          "cancelled page",
        );

        assert.equal(error.details?.["reason"], "cancelled");
        assert.equal(fetchSkipOf(error), null, "a cancel is the run's business, not this URL's");
      } finally {
        clearTimeout(timer);
      }
    },
  },
  {
    name: "does not open a connection for a caller who already gave up",
    async run(harness) {
      const controller = new AbortController();
      controller.abort();

      expectErr(
        await fetchPage(harness.port, harness.target(FIXTURE.page), { signal: controller.signal }),
        "E_CANCELLED",
        "already cancelled",
      );
      assert.equal(harness.pulled(), 0);
    },
  },
];

/** Wires the suite into a vitest file for one adapter; `create` must return a fresh harness. */
export function describeFetchContract(
  label: string,
  create: () => FetchHarness | Promise<FetchHarness>,
): void {
  describe(`FetchPort contract (${label})`, () => {
    for (const contractCase of FETCH_CONTRACT_CASES) {
      // Ninety seconds: one case pushes 24 MB through a socket and then stops
      // mid-body, which is slow whenever the machine is busy with something else
      // (it reads in about ten). The asserts, not the clock, are what this suite
      // is about.
      it(
        contractCase.name,
        async () => {
          const harness = await create();

          try {
            await contractCase.run(harness);
          } finally {
            await harness.close();
          }
        },
        90_000,
      );
    }
  });
}
