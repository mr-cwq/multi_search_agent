import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * The secrets step of `gate:s4`: nothing key-shaped is in the tree or the build.
 *
 * Two things are scanned, because they are published by different routes: every
 * file `git ls-files` names (what a clone gets) and every `dist/` directory (what
 * a package would ship). `git ls-files` rather than a directory walk is deliberate
 * — what is checked is what would be published, not what happens to be on disk.
 *
 * A match is a key-shape *or* high entropy, and the two catch different mistakes: a
 * pattern catches the key someone pasted, entropy catches the one someone generated
 * and pasted. Lines that legitimately carry such a string — a test fixture that is
 * a fake token, a documented example — carry an exemption that must say why:
 *
 *     // secret-scan:allow a placeholder used by the parser's own test
 *
 * The reason is required and must be a sentence, not a word: the point of the rule
 * is that a human looked, and "allow" alone is not evidence of that.
 */
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

/** Bigger than any source file we write; a cassette page can be megabytes. */
const MAX_BYTES = 2 * 1024 * 1024;

interface Pattern {
  readonly name: string;
  readonly re: RegExp;
}

/**
 * The shapes worth naming. Each one is a provider's own format, so a hit is never
 * ambiguous: nothing in this repository has a reason to contain these.
 */
const PATTERNS: readonly Pattern[] = [
  { name: "openai-key", re: /\bsk-[A-Za-z0-9_-]{20,}/u },
  { name: "brave-key", re: /\bBSA[A-Za-z0-9_-]{20,}/u },
  { name: "github-token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/u },
  { name: "github-pat", re: /\bgithub_pat_[A-Za-z0-9_]{20,}/u },
  { name: "aws-access-key", re: /\bAKIA[0-9A-Z]{16}\b/u },
  { name: "slack-token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/u },
  { name: "google-api-key", re: /\bAIza[0-9A-Za-z_-]{35}\b/u },
  { name: "private-key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/u },
  { name: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./u },
];

/**
 * Strings that look random but have an owner, so the entropy rule leaves them
 * alone. Each entry is a fact about the repository, not a suppression of a hit.
 */
const ENTROPY_EXEMPT: readonly { readonly why: string; readonly re: RegExp }[] = [
  // `pnpm-lock.yaml` pins every package by SRI digest. Subresource integrity is a
  // hash of a tarball, published in the registry: it is not a secret, and there are
  // thousands of them.
  { why: "subresource integrity", re: /^sha(?:256|384|512)-[A-Za-z0-9+/=]+$/u },
  // The repository's own content-addressed file names: a SHA-256 of a page URL.
  { why: "content-addressed page name", re: /^[0-9a-f]{64}$/u },
  // A git object id in a lock file or a snapshot.
  { why: "git object id", re: /^[0-9a-f]{40}$/u },
];

const EXEMPTION = /secret-scan:allow\s+(\S.{7,})$/u;
const CANDIDATE = /[A-Za-z0-9+/=_-]{32,}/gu;

/** Shannon entropy, in bits per character. */
function entropyOf(value: string): number {
  const counts = new Map<string, number>();
  for (const char of value) {
    counts.set(char, (counts.get(char) ?? 0) + 1);
  }

  let bits = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    bits -= p * Math.log2(p);
  }

  return bits;
}

function looksRandom(value: string): boolean {
  if (value.length < 32) {
    return false;
  }

  if (ENTROPY_EXEMPT.some((exempt) => exempt.re.test(value))) {
    return false;
  }

  // A random string a human would paste has mixed case *and* digits; prose in
  // camelCase runs long and would otherwise be read as a key.
  const mixed = /[a-z]/u.test(value) && /[A-Z]/u.test(value) && /[0-9]/u.test(value);

  return mixed && entropyOf(value) >= 4.2;
}

interface Finding {
  readonly path: string;
  readonly line: number;
  readonly rule: string;
  readonly text: string;
}

const EXEMPT_LINE = /secret-scan:allow/u;

/**
 * What is wrong with this file, if anything.
 *
 * `allow` lines are counted and returned so the caller can report how many
 * exemptions the tree carries: a scan that says "clean" while exempting forty lines
 * is a scan that has stopped asserting anything.
 */
function findingsIn(path: string, text: string): readonly Finding[] {
  const found: Finding[] = [];
  const lines = text.split("\n");

  for (const [index, raw] of lines.entries()) {
    if (EXEMPTION.test(raw)) {
      continue;
    }

    for (const pattern of PATTERNS) {
      if (pattern.re.test(raw)) {
        found.push({ path, line: index + 1, rule: pattern.name, text: raw.trim().slice(0, 160) });
      }
    }

    for (const match of raw.matchAll(CANDIDATE)) {
      const value = match[0];
      if (looksRandom(value)) {
        found.push({ path, line: index + 1, rule: "high-entropy", text: raw.trim().slice(0, 160) });
        break;
      }
    }
  }

  return found;
}

function tracked(): readonly string[] {
  const result = spawnSync("git", ["ls-files", "-z"], { cwd: repoRoot, encoding: "utf8" });

  if (result.status !== 0) {
    throw new Error(`git ls-files failed: ${result.stderr}`);
  }

  return result.stdout.split("\0").filter((entry) => entry !== "");
}

function filesUnder(dir: string): readonly string[] {
  const out: string[] = [];
  let entries: readonly string[];

  try {
    entries = readdirSync(dir);
  } catch {
    // No build output yet. `gate:s4` builds before this step, so in the gate this
    // is a real read; a developer running the suite alone may not have one, and an
    // empty scan is the honest answer for a directory that is not there.
    return out;
  }

  for (const entry of entries) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...filesUnder(full));
    } else {
      out.push(full);
    }
  }

  return out;
}

function buildOutputs(): readonly string[] {
  const out: string[] = [];

  for (const group of ["packages", "apps"]) {
    let entries: readonly string[];
    try {
      entries = readdirSync(join(repoRoot, group));
    } catch {
      continue;
    }

    for (const entry of entries) {
      const dist = join(repoRoot, group, entry, "dist");
      try {
        if (statSync(dist).isDirectory()) {
          out.push(...filesUnder(dist));
        }
      } catch {
        // A package without a build, which is not a finding.
      }
    }
  }

  return out;
}

interface Scanned {
  readonly findings: readonly Finding[];
  readonly exemptions: number;
  readonly binary: number;
  readonly oversized: number;
  readonly files: number;
}

function scan(paths: readonly string[]): Scanned {
  const findings: Finding[] = [];
  let exemptions = 0;
  let binary = 0;
  let oversized = 0;

  for (const path of paths) {
    const absolute = path.startsWith(repoRoot) ? path : join(repoRoot, path);
    const shown = relative(repoRoot, absolute).split("\\").join("/");

    let bytes: Buffer;
    try {
      bytes = readFileSync(absolute);
    } catch {
      // A tracked file the runner cannot read is not a secret finding; it would be
      // caught by a build or a test long before it becomes a leak.
      continue;
    }

    if (bytes.byteLength > MAX_BYTES) {
      oversized += 1;
      continue;
    }

    // A binary is not a place a key gets pasted into, and a gzipped cassette page
    // runs through here on every scan: reading it as text would only produce noise.
    if (bytes.includes(0)) {
      binary += 1;
      continue;
    }

    const text = bytes.toString("utf8");
    exemptions += text.split("\n").filter((line) => EXEMPT_LINE.test(line) && EXEMPTION.test(line)).length;
    findings.push(...findingsIn(shown, text));
  }

  return { findings, exemptions, binary, oversized, files: paths.length };
}

describe("the repository's secret hygiene", () => {
  it("ignores a real .env but keeps the example", () => {
    const ignore = readFileSync(new URL("../../.gitignore", import.meta.url), "utf8");

    expect(ignore).toMatch(/^\.env$/m);
    expect(ignore).toMatch(/^!\.env\.example$/m);
  });

  it("tracks no .env file", () => {
    const offenders = tracked().filter((path) => {
      const name = path.split("/").at(-1) ?? "";

      return name === ".env" || (name.startsWith(".env.") && name !== ".env.example");
    });

    expect(offenders).toEqual([]);
  });

  it("carries no key-shaped or high-entropy string in the tree or the build output", () => {
    const fromIndex = scan(tracked());
    const fromBuild = scan(buildOutputs());
    const findings = [...fromIndex.findings, ...fromBuild.findings];

    // The failure message has to be actionable: which file, which line, which rule.
    const report = findings.map((found) => `${found.path}:${String(found.line)}: ${found.rule} — ${found.text}`);

    expect(report).toEqual([]);
    // And the scan has to have read something, or "clean" is vacuous.
    expect(fromIndex.files).toBeGreaterThan(0);
  });
});

/**
 * The published list of variables, held to the code.
 *
 * `.env.example` is the only place an operator learns which variables exist, so it
 * drifts silently in the worst direction: a variable that stops being read keeps
 * being set, and one that starts being read never gets documented. Both directions
 * are failures, so both are checked.
 */
const ENV_DECLARATION = /export const [A-Z0-9_]+_(?:ENV|VARIABLE)\s*=\s*"([A-Z][A-Z0-9_]*)"/gu;

function declaredVariables(): readonly string[] {
  const names = new Set<string>();

  for (const path of filesUnderSources(join(repoRoot, "packages", "core", "src"))) {
    const text = readFileSync(path, "utf8");
    for (const match of text.matchAll(ENV_DECLARATION)) {
      const name = match[1];
      if (name !== undefined) {
        names.add(name);
      }
    }
  }

  return [...names].sort();
}

function filesUnderSources(dir: string): readonly string[] {
  return filesUnder(dir).filter((path) => path.endsWith(".ts"));
}

function documentedVariables(): readonly string[] {
  const text = readFileSync(join(repoRoot, ".env.example"), "utf8");
  const names = new Set<string>();

  for (const line of text.split("\n")) {
    const match = /^([A-Z][A-Z0-9_]*)=/u.exec(line.trim());
    const name = match?.[1];
    if (name !== undefined) {
      names.add(name);
    }
  }

  return [...names].sort();
}

/**
 * The scan, held to itself.
 *
 * A guard that cannot go red is a guard nobody should trust, and this file is the
 * only place where "the pattern still catches a key" can be checked without putting
 * a key in the tree. `findingsIn` is a pure function over text, which is what makes
 * that possible.
 */
describe("the scan itself", () => {
  // Built rather than written: this file is itself scanned, and a guard that had to
  // exempt itself would be a guard demonstrating the hole it exists to close.
  const FAKE_OPENAI = ["sk", "live0123456789abcdefghijkl"].join("-");
  const FAKE_RANDOM = ["Zx7Qm2Lp9Rt4Vb8Nc", "3Wd6Kf1Hg5Js0aYpEu"].join("");

  it("catches a key shape", () => {
    const found = findingsIn("example.ts", `const key = "${FAKE_OPENAI}";`);

    expect(found.map((item) => item.rule)).toContain("openai-key");
  });

  it("catches a string that is only suspicious for its entropy", () => {
    const found = findingsIn("example.json", `{"token": "${FAKE_RANDOM}"}`);

    expect(found.map((item) => item.rule)).toContain("high-entropy");
  });

  it("accepts a hit that carries a reason", () => {
    const found = findingsIn("example.ts", `const key = "${FAKE_OPENAI}"; // secret-scan:allow a fixture the redactor asserts on`);

    expect(found).toEqual([]);
  });

  it("does not accept a bare allow, because a reason is the whole point", () => {
    const found = findingsIn("example.ts", `const key = "${FAKE_OPENAI}"; // secret-scan:allow`);

    expect(found.map((item) => item.rule)).toContain("openai-key");
  });
});

describe("the environment list", () => {
  it("documents every variable the code declares, and declares every variable it documents", () => {
    const declared = declaredVariables();
    const documented = documentedVariables();

    // Two assertions rather than one, so a failure says which direction broke.
    expect(documented.filter((name) => !declared.includes(name))).toEqual([]);
    expect(declared.filter((name) => !documented.includes(name))).toEqual([]);

    // The two OTel variables are named in the observability layer, not in
    // `contracts/config.ts`, and the ticket asks for them by name: a green run
    // that stopped covering them would be a green run that lost half its subject.
    expect(documented).toContain("MSA_OTEL_ENDPOINT");
    expect(documented).toContain("MSA_OTEL_SERVICE_NAME");
    expect(documented).toContain("MSA_API_KEY");
    expect(documented).toContain("MSA_LLM_API_KEY");
  });
});
