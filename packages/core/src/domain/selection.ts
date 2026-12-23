import { appError } from "./errors.js";
import type { AppError } from "./errors.js";
import type { FetchSkip } from "./fetch-skip.js";
import { canonicalizeUrl } from "./identity.js";
import { err, ok } from "./result.js";
import type { Result } from "./result.js";
import type { SearchHit } from "./search-hit.js";

/**
 * From the hits one query returned to the list of pages worth fetching.
 *
 * Three rules decide the order, and each of them can be checked by hand, which is
 * the point: a ranking nobody can explain is a ranking nobody can debug on a
 * Tuesday when a report cites the wrong page.
 *
 * 1. **One URL, one slot.** Identity is {@link canonicalizeUrl}'s answer —
 *    tracking parameters and trailing slashes do not buy a page a second chance.
 *    The first hit in the engine's own order keeps the slot, and de-duplication
 *    happens *before* ranking, so which copy survives never depends on the policy.
 * 2. **Reputation, then age, then the engine.** A trusted host outranks a neutral
 *    one, which outranks a disfavoured one. Inside a tier, age is charged as a
 *    rank penalty: every {@link AGE_BUCKET_MS} the page has been around costs
 *    `freshnessWeight` places. Inside that, the engine's order stands.
 * 3. **The budget is the last word.** Only the first `maxFetches` of the shortlist
 *    are fetched; the rest are recorded as `over_budget` skips rather than
 *    dropped, so a run can say what it did not read.
 *
 * There is no score in [0, 1] anywhere. The one number age contributes is a whole
 * number of places, because a float would make the ordering impossible to redo by
 * hand and the ticket forbids a model.
 *
 * The policy is an argument, not a fact about the evidence: it decides what to
 * read, never what a page says. Nothing here is written into a Document or an
 * Evidence, so two runs with different policies can disagree about the reading
 * order and still hold the same evidence.
 */

const DAY_MS = 86_400_000;

/** Freshness is charged per month. Finer than that is noise for a research question. */
export const AGE_BUCKET_MS = 30 * DAY_MS;

/** Which host list a candidate matched. Ordered: `trusted` is the strongest claim. */
export type Reputation = "trusted" | "neutral" | "disfavoured";

const REPUTATION_ORDER: Readonly<Record<Reputation, number>> = {
  trusted: 0,
  neutral: 1,
  disfavoured: 2,
};

/**
 * What the caller believes about sources this run. Every field is optional; the
 * defaults are {@link SOURCE_DEFAULTS}.
 */
export interface SourcePolicy {
  /** Hosts (and their subdomains) worth reading first. */
  readonly trustedHosts?: readonly string[];
  /** Hosts (and their subdomains) to read last — content farms, mirrors, SEO pages. */
  readonly disfavouredHosts?: readonly string[];
  /** Places to fall back per month of age. `0` ignores dates entirely. */
  readonly freshnessWeight?: number;
  /** How deep the shortlist goes, after de-duplication. */
  readonly maxCandidates?: number;
  /** How many of the shortlist this run can afford to fetch. */
  readonly maxFetches?: number;
}

export const SOURCE_DEFAULTS: Required<Omit<SourcePolicy, "trustedHosts" | "disfavouredHosts">> = {
  freshnessWeight: 1,
  maxCandidates: 10,
  maxFetches: 8,
};

/** Whether the hit carried a date, or the engine simply said nothing. */
export type DateBasis = "declared" | "missing";

/** One URL that earned a place on the shortlist, with the reasons it sits where it does. */
export interface Candidate {
  /** 1-based position after ranking: `1` is fetched first. */
  readonly rank: number;
  /** The canonical URL: the one the fetch gates will see. */
  readonly url: string;
  readonly title: string;
  readonly snippet: string;
  readonly publishedAt: number | null;
  /** `missing` means "undated", which is never the same fact as "old". */
  readonly dateBasis: DateBasis;
  readonly host: string;
  readonly reputation: Reputation;
  /** Whole months old, times the policy's weight: the places age cost this URL. */
  readonly freshnessPenalty: number;
  /** Engine position plus {@link Candidate.freshnessPenalty}: smaller is earlier. */
  readonly score: number;
}

/** What selection decided, and what it did not. */
export interface Selection {
  /** The shortlist, ranked, at most `maxCandidates` long. */
  readonly candidates: readonly Candidate[];
  /** The prefix this run may fetch, at most `maxFetches` long. */
  readonly chosen: readonly Candidate[];
  /** One `over_budget` entry per candidate that ranked but fell past the fetch cap. */
  readonly skipped: readonly FetchSkip[];
  /** Hits that collapsed into an earlier hit of the same canonical URL. */
  readonly duplicates: number;
  /** Hits whose URL could not be canonicalised at all: never a candidate. */
  readonly unusable: number;
  /** Hits that ranked below the shortlist: considered, but never a candidate. */
  readonly dropped: number;
}

/** A candidate plus the engine position that broke its ties — and without a rank yet. */
interface Scored extends Omit<Candidate, "rank"> {
  readonly foundAt: number;
}

function invalid(field: string, message: string, value: unknown): AppError {
  return appError("E_INPUT_INVALID_VALUE", `${field} ${message}`, { field, value: String(value) });
}

/** A whole number at least `min`; anything else is a policy bug, not something to round. */
function countOf(
  field: string,
  value: number | undefined,
  fallback: number,
  min: number,
): Result<number, AppError> {
  const resolved = value ?? fallback;

  if (!Number.isInteger(resolved) || resolved < min) {
    return err(invalid(field, `must be a whole number of at least ${String(min)}`, resolved));
  }

  return ok(resolved);
}

function normaliseList(hosts: readonly string[] | undefined): readonly string[] {
  if (hosts === undefined) {
    return [];
  }

  return hosts
    .map((host) => host.trim().toLowerCase())
    .filter((host) => host !== "")
    .map((host) => (host.startsWith(".") ? host.slice(1) : host));
}

/** `csrc.nist.gov` matches `nist.gov`, but `notnist.gov` does not: the dot is the boundary. */
function matchesHost(host: string, list: readonly string[]): boolean {
  return list.some((entry) => host === entry || host.endsWith(`.${entry}`));
}

function hostOf(canonical: string): string {
  return new URL(canonical).hostname.toLowerCase();
}

function reputationOf(host: string, trusted: readonly string[], disfavoured: readonly string[]): Reputation {
  // The allow list wins a conflict: it is the more specific statement of intent.
  if (matchesHost(host, trusted)) {
    return "trusted";
  }
  if (matchesHost(host, disfavoured)) {
    return "disfavoured";
  }

  return "neutral";
}

/** Whole months since publication, never negative: a date in the future is "now". */
export function ageInBuckets(publishedAt: number, now: number): number {
  const age = now - publishedAt;

  return age <= 0 ? 0 : Math.floor(age / AGE_BUCKET_MS);
}

function compareCandidates(left: Scored, right: Scored, dateCounts: boolean): number {
  const reputation =
    REPUTATION_ORDER[left.reputation] - REPUTATION_ORDER[right.reputation];
  if (reputation !== 0) {
    return reputation;
  }

  // An undatable page never outranks a page we can date — but only when dates are
  // being weighed at all. With weight 0 the date is irrelevant, so it sorts nothing.
  if (dateCounts) {
    const dated = Number(left.dateBasis === "missing") - Number(right.dateBasis === "missing");
    if (dated !== 0) {
      return dated;
    }
  }

  if (left.score !== right.score) {
    return left.score - right.score;
  }

  return left.foundAt - right.foundAt;
}

/**
 * The shortlist for one query's hits.
 *
 * `now` is a parameter rather than a clock read so the same hits, policy and `now`
 * always produce the same order — which is what makes the ranking testable and a
 * run reproducible.
 */
export function selectSources(
  hits: readonly SearchHit[],
  policy: SourcePolicy = {},
  now: number = Date.now(),
): Result<Selection, AppError> {
  if (!Number.isFinite(now)) {
    return err(invalid("now", "must be a finite epoch-millisecond timestamp", now));
  }

  const weight = countOf(
    "freshnessWeight",
    policy.freshnessWeight,
    SOURCE_DEFAULTS.freshnessWeight,
    0,
  );
  if (!weight.ok) {
    return weight;
  }

  const maxCandidates = countOf(
    "maxCandidates",
    policy.maxCandidates,
    SOURCE_DEFAULTS.maxCandidates,
    1,
  );
  if (!maxCandidates.ok) {
    return maxCandidates;
  }

  const maxFetches = countOf("maxFetches", policy.maxFetches, SOURCE_DEFAULTS.maxFetches, 1);
  if (!maxFetches.ok) {
    return maxFetches;
  }

  const shortlistLimit = maxCandidates.value;
  const fetchLimit = maxFetches.value;

  if (fetchLimit > shortlistLimit) {
    return err(
      invalid(
        "maxFetches",
        `must not exceed maxCandidates (${String(shortlistLimit)})`,
        fetchLimit,
      ),
    );
  }

  const trusted = normaliseList(policy.trustedHosts);
  const disfavoured = normaliseList(policy.disfavouredHosts);

  const dateCounts = weight.value > 0;

  // One pass: canonicalise, drop what cannot be a URL, keep the first of each URL,
  // and score as we go — the engine position is the index in this list.
  const scored: Scored[] = [];
  const seen = new Set<string>();
  let duplicates = 0;
  let unusable = 0;

  for (const hit of hits) {
    const canonical = canonicalizeUrl(hit.url);
    if (!canonical.ok) {
      unusable += 1;
      continue;
    }
    if (seen.has(canonical.value)) {
      duplicates += 1;
      continue;
    }

    seen.add(canonical.value);

    const foundAt = scored.length;
    const host = hostOf(canonical.value);
    const freshnessPenalty =
      hit.publishedAt === null ? 0 : ageInBuckets(hit.publishedAt, now) * weight.value;

    scored.push({
      url: canonical.value,
      title: hit.title,
      snippet: hit.snippet,
      publishedAt: hit.publishedAt,
      dateBasis: hit.publishedAt === null ? "missing" : "declared",
      host,
      reputation: reputationOf(host, trusted, disfavoured),
      freshnessPenalty,
      score: foundAt + freshnessPenalty,
      foundAt,
    });
  }

  scored.sort((left, right) => compareCandidates(left, right, dateCounts));

  const shortlist = scored.slice(0, shortlistLimit).map((candidate, index) => ({
    ...candidate,
    rank: index + 1,
  }));
  const chosen = shortlist.slice(0, fetchLimit);
  const dropped = scored.length - shortlist.length;
  const skipped: FetchSkip[] = shortlist.slice(fetchLimit).map((candidate) => ({
    reason: "over_budget",
    url: candidate.url,
    // The count of what never made the shortlist belongs on every skip line: a
    // reader of the ledger should not have to open the run to learn it.
    detail: `rank ${String(candidate.rank)} of ${String(shortlist.length)}: this run fetches at most ${String(fetchLimit)} pages${dropped === 0 ? "" : `, and ${String(dropped)} further hits ranked below the shortlist`}`,
  }));

  return ok({
    candidates: shortlist,
    chosen,
    skipped,
    duplicates,
    unusable,
    dropped,
  });
}
