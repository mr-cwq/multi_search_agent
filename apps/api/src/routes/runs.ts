import type { FastifyInstance } from "fastify";

import { appError, readReport, reportJsonOf, watchRun } from "@msa/core";
import type { Clock, RunStore, StepOutputStore } from "@msa/core";

import { responseSink, SSE_HEADERS, streamFrames } from "../sse.js";

/**
 * The read surface: what another process may ask about a run (ADR-0008).
 *
 * Read-only on purpose. A run is created and driven by the CLI, so every route
 * here is a `GET` and nothing else — a `POST /runs` would be a second writer of
 * the same log with a different failure model, and the ticket's "no write routes"
 * is a claim the tests assert rather than a comment.
 */

/** Enough recent runs for an operator's list, not enough to be a dump. */
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

export interface RunRouteOptions {
  readonly store: RunStore;
  readonly outputs: StepOutputStore;
  readonly clock: Clock;
  readonly heartbeatMs?: number | undefined;
  readonly pollMs?: number | undefined;
}

/**
 * `Last-Event-ID` is a sequence number or it is nothing. Anything else is refused
 * before the stream opens, because a cursor that silently means "from the start"
 * would replay a whole run to a client that asked to continue one.
 */
function parseLastEventId(header: string | readonly string[] | undefined): number | undefined {
  if (header === undefined) {
    return undefined;
  }

  // Node hands over an array when the header was sent twice, and two cursors are
  // not a cursor.
  const value = typeof header === "string" ? header : header.join(",");
  const trimmed = value.trim();
  if (!/^\d+$/u.test(trimmed)) {
    throw appError("E_INPUT_INVALID", `Last-Event-ID must be a sequence number, got "${value}"`, {
      header: value,
    });
  }

  return Number(trimmed);
}

export function registerRunRoutes(server: FastifyInstance, options: RunRouteOptions): void {
  const { store, outputs, clock } = options;

  server.get(
    "/runs",
    {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT },
          },
        },
      },
    },
    (request) => {
      const { limit = DEFAULT_LIMIT } = request.query as { limit?: number };

      const listed = store.listRuns(limit);
      if (!listed.ok) {
        throw listed.error;
      }

      return { runs: listed.value };
    },
  );

  server.get("/runs/:id", (request) => {
    const { id } = request.params as { id: string };

    // Read the log itself rather than trusting the projection's `last_seq`: `lastSeq`
    // is then defined as "the seq of the last event in this body", so a reader can
    // never be handed a sequence number that the events beside it do not contain.
    // (The steps still come from the snapshot, so they may trail the last event by
    // one append — the one inconsistency that is inherent, and visible.)
    const snapshot = store.getRun(id);
    if (!snapshot.ok) {
      throw snapshot.error;
    }

    const events = store.listEvents(id);
    if (!events.ok) {
      throw events.error;
    }

    return {
      run: snapshot.value.run,
      steps: snapshot.value.steps,
      lastSeq: events.value.at(-1)?.seq ?? 0,
      events: events.value,
    };
  });

  /**
   * The report the run published, as the document itself.
   *
   * The reader is the CLI's reader — `readReport` — so "which artifact is the
   * report" has one answer in this repository, and the bytes come from
   * `reportJsonOf`, the same string `msa run report --json` prints. There is no
   * second shape here to drift: a client that wants the report parses this body,
   * and a client that wants the run's log asks for `/runs/:id`.
   *
   * "No report" is a 404 with a code (`E_REPORT_NOT_FOUND`), not a 500: a run that
   * is still working has an answer, and it is not "internal error".
   */
  server.get("/runs/:id/report", (request, reply) => {
    const { id } = request.params as { id: string };

    const read = readReport(store, outputs, id);
    if (!read.ok) {
      throw read.error;
    }

    return reply.type("application/json").send(reportJsonOf(read.value));
  });

  server.get("/runs/:id/events", async (request, reply) => {
    const { id } = request.params as { id: string };
    const lastEventId = parseLastEventId(request.headers["last-event-id"]);

    // Answered before a single header is written, so an unknown run is a 404 with
    // a body rather than an empty stream that looks like a finished one.
    const snapshot = store.getRun(id);
    if (!snapshot.ok) {
      throw snapshot.error;
    }

    const client = new AbortController();
    const gone = (): void => {
      client.abort();
    };
    request.raw.on("close", gone);

    reply.hijack();
    reply.raw.writeHead(200, SSE_HEADERS);

    try {
      const frames = watchRun(
        id,
        { runs: store, clock },
        {
          lastEventId,
          signal: client.signal,
          ...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
          ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
        },
      );

      const outcome = await streamFrames(frames, responseSink(reply.raw), client.signal);

      // A stream that broke and a client that left are told apart here, because
      // nothing downstream can: the socket is already gone either way.
      if (outcome === "failed") {
        request.log.warn({ runId: id }, "the event stream failed and was cut");
      }
    } finally {
      request.raw.off("close", gone);

      if (!reply.raw.writableEnded) {
        reply.raw.end();
      }
    }
  });
}
