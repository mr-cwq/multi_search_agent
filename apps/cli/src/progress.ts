import { describeEvent } from "@msa/core";
import type { RunEvent, RunStore } from "@msa/core";

/**
 * What a live run prints while it runs, in the two shapes a caller can use.
 *
 * On a terminal, one sentence per event — the same `describeEvent` `inspect`
 * prints, so a run watched live and a run read afterwards say the same things.
 * In a pipe, one JSON object per line and nothing else, because the reader there
 * is a program and a sentence is not parseable. Neither shape is a second source
 * of truth: both read the log the run is writing.
 */

export function lineFor(tty: boolean, event: RunEvent): string {
  return tty ? describeEvent(event) : JSON.stringify(event);
}

export interface WatchOptions {
  readonly tty: boolean;
  /** How often the log is re-read. A terminal does not need to be told faster. */
  readonly intervalMs?: number;
  readonly write: (chunk: string) => void;
}

export interface Watcher {
  /** Prints the events appended since the last look. */
  drain(): void;
  /** Stops the timer. Does not drain: the caller decides whether the tail matters. */
  stop(): void;
}

/**
 * Follows one run's log by re-reading it, rather than by subscribing to writes:
 * the store is the only interface both the CLI and the API share (ADR-0004), and
 * a run started in this process and one started in another are read the same way.
 */
export function watchRunEvents(store: RunStore, runId: string, options: WatchOptions): Watcher {
  let seen = 0;

  const drain = (): void => {
    const events = store.listEvents(runId);
    if (!events.ok) {
      // A read that fails is reported by whoever owns the run; the watcher stops
      // quoting a log it cannot see rather than printing a partial timeline.
      return;
    }

    for (const event of events.value.slice(seen)) {
      seen += 1;
      options.write(`${lineFor(options.tty, event)}\n`);
    }
  };

  drain();

  const timer = setInterval(drain, options.intervalMs ?? 200);
  // A watcher must never be the reason a process stays alive.
  timer.unref();

  return { drain, stop: () => clearInterval(timer) };
}
