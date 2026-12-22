import type { RunStatus, StepStatus } from "./status.js";

export interface RunConstraints {
  readonly maxRounds: number;
  readonly budgetUsd: number;
}

export interface Run {
  readonly id: string;
  readonly question: string;
  readonly status: RunStatus;
  readonly createdAt: number;
  readonly constraints: RunConstraints;
}

/** What a Step does. Deliberately not a graph: no parents, edges or nodes. */
export const STEP_KINDS = [
  "plan",
  "search",
  "fetch",
  "extract",
  "synthesize",
  "support-gate",
] as const;

export type StepKind = (typeof STEP_KINDS)[number];

export interface Step {
  readonly id: string;
  readonly runId: string;
  readonly kind: StepKind;
  readonly inputHash: string;
  readonly status: StepStatus;
  readonly attempts: number;
  readonly createdAt: number;
}
