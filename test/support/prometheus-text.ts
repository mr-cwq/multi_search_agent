/**
 * A strict reader for the Prometheus text exposition format (0.0.4), written
 * from the spec so the /metrics assertion does not need `promtool` or any other
 * binary in CI. It is deliberately stricter than a lenient reader: anything our
 * exporter emits has to fit the grammar, and anything ambiguous is an error.
 *
 * Grammar rules enforced here, per line:
 *
 * - `# HELP <name> <text>` at most once per family, before its samples
 * - `# TYPE <name> counter|gauge|histogram|summary|untyped`, same
 * - `<name>{<labels>} <value>` or `<name> <value>`
 * - no blank line except the final newline, no unknown directive, no duplicate
 *   sample for the same label set, and the body ends with a single newline
 */

export interface ParsedSample {
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly value: number;
}

export interface ParsedFamily {
  readonly name: string;
  readonly help: string | null;
  readonly type: string | null;
  readonly samples: readonly ParsedSample[];
}

const METRIC_NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*/;
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const SAMPLE_VALUE = /^(?:NaN|[+-]?Inf|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)$/;
const DIRECTIVE = /^# (HELP|TYPE) ([a-zA-Z_:][a-zA-Z0-9_:]*)(?: (.*))?$/;
const TYPES = new Set(["counter", "gauge", "histogram", "summary", "untyped"]);

class PrometheusTextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PrometheusTextError";
  }
}

function fail(line: number, reason: string, text: string): never {
  throw new PrometheusTextError(`line ${line}: ${reason}: ${JSON.stringify(text)}`);
}

function unescape(raw: string, line: number): string {
  let out = "";
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index];
    if (char !== "\\") {
      out += char;
      continue;
    }

    const next = raw[index + 1];
    if (next === "\\") {
      out += "\\";
    } else if (next === '"') {
      out += '"';
    } else if (next === "n") {
      out += "\n";
    } else {
      fail(line, `unknown escape \\${String(next)}`, raw);
    }
    index += 1;
  }

  return out;
}

function parseLabels(source: string, line: number, text: string): Record<string, string> {
  const labels: Record<string, string> = {};
  const inner = source.slice(1, -1);
  if (inner === "") {
    return labels;
  }

  let index = 0;
  while (index < inner.length) {
    const nameMatch = /^([a-zA-Z_][a-zA-Z0-9_]*)="/.exec(inner.slice(index));
    if (nameMatch === null) {
      fail(line, "malformed label", text);
    }

    const name = nameMatch[1] ?? "";
    if (!LABEL_NAME.test(name)) {
      fail(line, `bad label name ${name}`, text);
    }
    if (Object.hasOwn(labels, name)) {
      fail(line, `duplicate label ${name}`, text);
    }
    index += nameMatch[0].length;

    let raw = "";
    let closed = false;
    while (index < inner.length) {
      const char = inner[index];
      if (char === "\\") {
        raw += char + (inner[index + 1] ?? "");
        index += 2;
        continue;
      }
      if (char === '"') {
        closed = true;
        index += 1;
        break;
      }
      raw += char;
      index += 1;
    }
    if (!closed) {
      fail(line, `unterminated label value for ${name}`, text);
    }

    labels[name] = unescape(raw, line);

    if (index < inner.length) {
      if (inner[index] !== ",") {
        fail(line, "labels must be separated by a comma", text);
      }
      index += 1;
    }
  }

  return labels;
}

function parseValue(token: string, line: number, text: string): number {
  if (!SAMPLE_VALUE.test(token)) {
    fail(line, `not a sample value: ${token}`, text);
  }

  return Number(token.replace("+Inf", "Infinity").replace("-Inf", "-Infinity"));
}

/** The sample names a histogram's family owns, per the exposition format. */
const HISTOGRAM_SUFFIXES = ["_bucket", "_sum", "_count"] as const;

/**
 * Which family a sample belongs to. A histogram is declared once, under its base
 * name, and its samples carry `_bucket` / `_sum` / `_count`; every other family's
 * samples carry the declared name itself. The suffix is only stripped when the base
 * really is a declared histogram, so a counter that happens to end in `_sum` keeps
 * its own family.
 */
function owningFamily(
  families: ReadonlyMap<string, { type: string | null }>,
  name: string,
): string {
  for (const suffix of HISTOGRAM_SUFFIXES) {
    if (!name.endsWith(suffix)) {
      continue;
    }

    const base = name.slice(0, -suffix.length);
    if (families.get(base)?.type === "histogram") {
      return base;
    }
  }

  return name;
}

interface RawSample {
  readonly name: string;
  readonly labelSource: string | null;
  readonly rest: string;
}

/**
 * Split `<name>[{<labels>}] <value>` by hand: a label value may contain braces,
 * quotes and escaped quotes, so a regex over the whole line would either be
 * wrong or unreadable.
 */
function readSample(text: string, line: number): RawSample {
  const nameMatch = METRIC_NAME.exec(text);
  if (nameMatch === null) {
    fail(line, "not a sample line", text);
  }

  const name = nameMatch[0] ?? "";
  let index = name.length;
  let labelSource: string | null = null;

  if (text[index] === "{") {
    const start = index;
    let quoted = false;
    for (index += 1; index < text.length; index += 1) {
      const char = text[index];
      if (quoted) {
        if (char === "\\") {
          index += 1;
        } else if (char === '"') {
          quoted = false;
        }
        continue;
      }
      if (char === '"') {
        quoted = true;
      } else if (char === "}") {
        break;
      }
    }

    if (index >= text.length) {
      fail(line, "unterminated label set", text);
    }

    labelSource = text.slice(start, index + 1);
    index += 1;
  }

  if (text[index] !== " ") {
    fail(line, "the label set and the value are separated by exactly one space", text);
  }

  return { name, labelSource, rest: text.slice(index + 1) };
}

/** Parses the body of a `/metrics` response; throws on anything off-spec. */
export function parsePrometheusText(body: string): ParsedFamily[] {
  if (body === "") {
    return [];
  }
  if (!body.endsWith("\n")) {
    fail(body.split("\n").length, "the body must end with a newline", body.slice(-20));
  }

  const lines = body.slice(0, -1).split("\n");
  const families = new Map<string, { name: string; help: string | null; type: string | null; samples: ParsedSample[] }>();

  const familyFor = (name: string): { name: string; help: string | null; type: string | null; samples: ParsedSample[] } => {
    const existing = families.get(name);
    if (existing !== undefined) {
      return existing;
    }

    const created = { name, help: null as string | null, type: null as string | null, samples: [] as ParsedSample[] };
    families.set(name, created);

    return created;
  };

  for (const [offset, text] of lines.entries()) {
    const line = offset + 1;
    if (text.trim() === "") {
      fail(line, "blank line inside the body", text);
    }

    if (text.startsWith("#")) {
      const directive = DIRECTIVE.exec(text);
      if (directive === null) {
        fail(line, "unknown directive", text);
      }

      const [, kind = "", name = "", rest = ""] = directive;
      const family = familyFor(name);
      if (family.samples.length > 0) {
        fail(line, `# ${kind} for ${name} comes after its samples`, text);
      }

      if (kind === "HELP") {
        if (family.help !== null) {
          fail(line, `second # HELP for ${name}`, text);
        }
        family.help = rest;
      } else {
        if (family.type !== null) {
          fail(line, `second # TYPE for ${name}`, text);
        }
        if (!TYPES.has(rest)) {
          fail(line, `unknown metric type ${rest}`, text);
        }
        family.type = rest;
      }
      continue;
    }

    const { name: sampleName, labelSource, rest } = readSample(text, line);

    const family = familyFor(owningFamily(families, sampleName));
    if (family.type === null) {
      fail(line, `sample for ${sampleName} before its # TYPE`, text);
    }

    const labels = labelSource === null ? {} : parseLabels(labelSource, line, text);
    const tokens = rest.split(" ").filter((token) => token !== "");
    if (tokens.length < 1 || tokens.length > 2) {
      fail(line, "a sample is `<value>` or `<value> <timestamp>`", text);
    }
    if (tokens.length === 2 && !/^-?\d+$/.test(tokens[1] ?? "")) {
      fail(line, "the timestamp must be an integer", text);
    }

    // The name is part of the key: a histogram's `_bucket` and `_count` samples can
    // carry the same (empty) label set and are still different samples.
    const key = JSON.stringify([sampleName, Object.entries(labels).sort()]);
    if (
      family.samples.some(
        (existing) => JSON.stringify([existing.name, Object.entries(existing.labels).sort()]) === key,
      )
    ) {
      fail(line, `duplicate sample for ${sampleName}`, text);
    }

    family.samples.push({ name: sampleName, labels, value: parseValue(tokens[0] ?? "", line, text) });
  }

  return [...families.values()];
}

/** Names present in the output, so a test can assert nothing unregistered leaked in. */
export function sampleNames(families: readonly ParsedFamily[]): string[] {
  return [...new Set(families.flatMap((family) => family.samples.map((sample) => sample.name)))];
}
