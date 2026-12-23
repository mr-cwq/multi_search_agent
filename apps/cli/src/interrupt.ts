import { cancelRun } from "@msa/core";
import type { Clock, RunStore } from "@msa/core";

/** The signal a terminal session sends; named so a test can pass it too. */
export type InterruptSignal = "SIGINT";

export interface InterruptDeps {
  readonly runs: RunStore;
  readonly clock: Clock;
  readonly runId: string;
  /** What gets aborted once the verdict is on disk. */
  readonly controller: AbortController;
  /** Where a write failure is said out loud; stderr in production. */
  readonly warn: (line: string) => void;
}

/**
 * Ctrl-C, in the only order that cannot leave the run lying: **the terminal
 * status is written first, then the work is aborted.**
 *
 * The order is the whole design. Aborting first and recording afterwards leaves
 * a `running` row whenever the process dies between the two — the run then looks
 * alive forever, and `msa inspect` has no way to tell it from a run that is
 * genuinely working. Writing first means the log is already correct even if the
 * abort's unwind is cut short by a second Ctrl-C.
 *
 * The handler is idempotent: a second signal finds the verdict already there
 * (`cancelRun` reads before it writes) and writes nothing. It also never
 * overwrites a verdict — if the report landed while the operator was reaching
 * for Ctrl-C, the run stays `succeeded` and the exit code follows it.
 */
export function createInterrupt(deps: InterruptDeps): (signal: InterruptSignal) => void {
  let stopped = false;

  return (signal) => {
    if (stopped) {
      return;
    }

    stopped = true;

    const cancelled = cancelRun({ runs: deps.runs, clock: deps.clock }, { runId: deps.runId, reason: signal });
    if (!cancelled.ok) {
      // Nothing was written, but the money is still being spent: stop the work
      // anyway and say why the log will not show a cancel.
      deps.warn(`msa: ${cancelled.error.code}: ${cancelled.error.message}\n`);
    }

    deps.controller.abort(signal);
  };
}
