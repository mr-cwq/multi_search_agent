import { describe, expect, it } from "vitest";

import { createLogger, scrubbedLine } from "../src/index.js";

type LogRecord = Record<string, unknown>;

function collector() {
  const lines: string[] = [];

  return {
    lines,
    sink: {
      write: (line: string) => {
        lines.push(line);
      },
    },
  };
}

function parsed(lines: readonly string[]): LogRecord[] {
  return lines.map((line) => JSON.parse(line) as LogRecord);
}

describe("log line shape", () => {
  it("writes one parseable JSON object per event with the agreed keys", () => {
    const collected = collector();
    const logger = createLogger({ level: "info", sink: collected.sink });

    logger.info("run started", { question: "why?" });

    expect(collected.lines).toHaveLength(1);
    const [record] = parsed(collected.lines);
    expect(record).toMatchObject({
      level: "info",
      msg: "run started",
      run_id: null,
      step_id: null,
      question: "why?",
    });
    expect(typeof record?.["time"]).toBe("number");
    expect((collected.lines[0] ?? "").trimEnd()).not.toContain("\n");
  });

  it("keeps the correlation ids of a child logger on every line", () => {
    const collected = collector();
    const logger = createLogger({ level: "info", sink: collected.sink }).child({
      runId: "run_01",
      stepId: "step_02",
    });

    logger.info("phase");
    logger.warn("slow phase");

    expect(parsed(collected.lines)).toMatchObject([
      { level: "info", run_id: "run_01", step_id: "step_02" },
      { level: "warn", run_id: "run_01", step_id: "step_02" },
    ]);
  });

  it("drops events below the configured level", () => {
    const collected = collector();
    const logger = createLogger({ level: "warn", sink: collected.sink });

    logger.debug("noise");
    logger.info("noise");
    logger.warn("kept");

    expect(parsed(collected.lines)).toHaveLength(1);
    expect(parsed(collected.lines)[0]).toMatchObject({ level: "warn", msg: "kept" });
  });
});

describe("secret redaction", () => {
  // Fakes on purpose: the redactor is asserted on strings that are shaped like the
  // real thing. The two that the repository's secret scan would otherwise flag carry
  // a reason, because a scan whose exemptions are silent stops meaning anything.
  const secrets = [
    "sk-live-abcdef123456",
    "ghp_0123456789abcdefghijklmnop", // secret-scan:allow a fake token the redactor is asserted on
    "Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature",
  ];

  it("never writes a known secret shape from the message", () => {
    const collected = collector();
    const logger = createLogger({ level: "info", sink: collected.sink });

    for (const secret of secrets) {
      logger.info(`calling with ${secret}`);
    }

    for (const secret of secrets) {
      expect(collected.lines.join("\n")).not.toContain(secret);
    }
    expect(collected.lines.join("\n")).toContain("***");
  });

  it("redacts nested fields, arrays and error stacks", () => {
    const collected = collector();
    const logger = createLogger({ level: "info", sink: collected.sink });
    const failure = new Error("upstream said Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature");

    logger.fail("E_FETCH_FAILED", "request failed", {
      request: { headers: { authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature" } },
      attempts: ["sk-live-abcdef123456", { nested: "ghp_0123456789abcdefghijklmnop" }], // secret-scan:allow the same fakes, this time nested
      error: failure,
    });

    const joined = collected.lines.join("\n");
    for (const secret of secrets) {
      expect(joined).not.toContain(secret);
    }
    const [record] = parsed(collected.lines);
    expect(record?.["error"]).toMatchObject({ name: "Error", message: expect.stringContaining("***") as string });
  });
});

describe("concurrent runs", () => {
  it("keeps each run's lines attributed to its own run_id", async () => {
    const collected = collector();
    const logger = createLogger({ level: "info", sink: collected.sink });

    const run = async (runId: string): Promise<void> => {
      const child = logger.child({ runId });
      for (const round of [1, 2, 3]) {
        await Promise.resolve();
        child.info(`round ${String(round)}`);
      }
    };

    await Promise.all([run("run_a"), run("run_b")]);

    const records = parsed(collected.lines);
    expect(records).toHaveLength(6);
    const messagesOf = (runId: string): string[] =>
      records.filter((record) => record["run_id"] === runId).map((record) => String(record["msg"]));

    expect(messagesOf("run_a")).toEqual(["round 1", "round 2", "round 3"]);
    expect(messagesOf("run_b")).toEqual(["round 1", "round 2", "round 3"]);
    expect(records.map((record) => record["run_id"])).not.toContain(null);
  });
});

describe("one event, one export line", () => {
  it("scrubs a line by the same rules the sink uses, and masks a detail's address", () => {
    const line = scrubbedLine({
      seq: 4,
      payload: {
        type: "step.ended",
        detail: "the model did not answer at https://llm.example.test/v1/chat",
        note: "kept as written: https://example.test/doc",
        token: "sk-live-abcdef123456",
      },
    });

    const parsed = JSON.parse(line) as { payload: { detail: string; note: string } };

    // Inside a detail, the address goes; the sentence stays.
    expect(parsed.payload.detail).toBe("the model did not answer at ***");
    // Outside a detail the line is a log line, and a log line keeps its sentence.
    expect(parsed.payload.note).toContain("https://example.test/doc");
    // A key is never allowed to ride out of a run, whichever field it is in.
    expect(line).not.toContain("sk-live-abcdef123456");
  });
});

describe("write failures", () => {
  it("reports a failing sink instead of swallowing it", () => {
    const failures: unknown[] = [];
    const logger = createLogger({
      level: "info",
      sink: {
        write: () => {
          throw new Error("ENOSPC: no space left on device");
        },
      },
      onWriteFailure: (error) => {
        failures.push(error);
      },
    });

    expect(() => {
      logger.info("this cannot be written");
    }).not.toThrow();
    expect(failures).toHaveLength(1);
    expect(String(failures[0])).toContain("ENOSPC");
  });
});
