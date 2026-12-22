import { randomBytes } from "node:crypto";

/**
 * A run id is a label a human types into `msa inspect`, so it is readable and
 * prefixed rather than a bare UUID: `run_` plus 12 hex characters from the OS
 * entropy pool. Collision odds are irrelevant at one process per run; the prefix
 * is what lets a log line be recognised at a glance.
 */
export function newRunId(): string {
  return `run_${randomBytes(6).toString("hex")}`;
}
