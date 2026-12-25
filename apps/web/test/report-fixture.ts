import type { Report } from "@msa/core/browser";

/**
 * One report, built the way the gate publishes one, for tests that need a document
 * and do not need a run.
 *
 * It is a **valid** document: every field `ReportDocumentSchema` names is here, the
 * numbers add up (`claimsTotal` counts the claims in `sections`, `byReason` counts
 * the refusals), and the two citations are the two the claims point at. A fixture
 * that only checked the happy path would be this file; the variants below exist so
 * the unhappy ones are as cheap to write as the happy one.
 */

const base: Report = {
  title: "SQLite 的全文检索与排序",
  sections: [
    {
      title: "索引",
      claims: [
        { id: "c1", text: "FTS5 的倒排索引把词映射到行，而不是把行映射到词。", citations: [1] },
        { id: "c2", text: "bm25 的排序在 FTS5 里是一次 ORDER BY rank。", citations: [1, 2] },
      ],
    },
    {
      title: "代价",
      claims: [{ id: "c3", text: "写入时维护倒排，代价随文档长度线性增长。", citations: [2] }],
    },
  ],
  citations: [
    {
      n: 1,
      evidenceId: "ev_000000000001",
      documentId: "doc_000000000001",
      url: "https://example.test/fts5",
      offset: 120,
      quote: "FTS5 maintains an inverted index mapping tokens to rows.",
      reachable: null,
    },
    {
      n: 2,
      evidenceId: "ev_000000000002",
      documentId: "doc_000000000002",
      url: "https://example.test/ranking",
      offset: 40,
      quote: "Ordering by rank runs the bm25 scorer over the matched rows.",
      reachable: null,
    },
  ],
  unsupported: [],
  stats: {
    claimsTotal: 3,
    unsupportedTotal: 0,
    citationOffered: 4,
    citationResolved: 4,
    citationResolveRatio: 1,
    byReason: { no_citation: 0, missing_evidence: 0, offset_mismatch: 0, source_gone: 0 },
  },
  metadata: {
    rounds: 2,
    sources: ["https://example.test/fts5", "https://example.test/ranking"],
    degraded: [],
    usage: { inputTokens: 1_800, outputTokens: 240, microUsd: 3_400 },
    costUsd: "0.003400",
    pricingVersion: "2025-01",
    model: "scripted-report",
    gateVersion: 1,
  },
};

/** A fresh copy of the healthy report, so a test may edit it without touching the next. */
export function reportDocument(): Report {
  return structuredClone(base);
}

/**
 * The same report with one refusal per reason — the four codes, one each, so a
 * list can be checked for ordering, for text, and for the two families.
 */
export function reportWithFourRefusals(): Report {
  const report = reportDocument();
  const unsupported = [
    { text: "这一条没有给出来处。", reason: "no_citation" as const, cites: [] as number[], section: "索引" },
    { text: "这一条指的是第 7 行，那行不存在。", reason: "missing_evidence" as const, cites: [7], section: "索引" },
    { text: "这一条指的偏移对不上库里的记录。", reason: "offset_mismatch" as const, cites: [2], section: "代价" },
    { text: "这一条引的页面已经不在库里了。", reason: "source_gone" as const, cites: [2], section: "代价" },
  ];

  return {
    ...report,
    unsupported,
    stats: {
      ...report.stats,
      unsupportedTotal: unsupported.length,
      byReason: { no_citation: 1, missing_evidence: 1, offset_mismatch: 1, source_gone: 1 },
    },
  };
}

/** A report where nothing offered a citation: the ratio is `1`, not `0`. */
export function reportWithNoOffers(): Report {
  const report = reportDocument();

  return {
    ...report,
    sections: [{ title: "索引", claims: [{ id: "c1", text: "这一条没有引任何东西。", citations: [] }] }],
    citations: [],
    stats: {
      ...report.stats,
      claimsTotal: 1,
      citationOffered: 0,
      citationResolved: 0,
      citationResolveRatio: 1,
    },
  };
}

/**
 * The report a reader should be able to look at without anything executing: every
 * text position — title, section name, claim, quote — carries an attack string.
 */
export const ATTACK_SAMPLES = [
  "<script>alert(1)</script>",
  "<img src=x onerror=alert(1)>",
  "javascript:alert(1)",
  "<!--[if IE]><script>alert(1)</script><![endif]-->",
  "&lt;script&gt;alert(1)&lt;/script&gt;",
  "\"><svg onload=alert(1)>",
] as const;

export function reportWithAttacks(): Report {
  const report = reportDocument();
  const [first, second] = ATTACK_SAMPLES;

  return {
    ...report,
    title: `攻击样本 ${first ?? ""}`,
    sections: [
      {
        title: `小节 ${second ?? ""}`,
        claims: ATTACK_SAMPLES.slice(0, 3).map((sample, index) => ({
          id: `c${String(index + 1)}`,
          text: `断言 ${sample}`,
          citations: [1],
        })),
      },
    ],
    citations: report.citations.map((citation) => ({
      ...citation,
      quote: `原文 ${ATTACK_SAMPLES[3] ?? ""}`,
      url: "javascript:alert(1)",
    })),
  };
}
