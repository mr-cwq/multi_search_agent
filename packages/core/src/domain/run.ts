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

/**
 * What a Step does. Deliberately not a graph: no parents, edges or nodes.
 *
 * Four kinds, because one step is one unit of work a run can be resumed on
 * (ADR-0006): planning, one retrieval round, synthesis, and the support gate.
 * The per-leg kinds (`search`, `fetch`, `extract`) that the pipeline used to be
 * sketched in are gone: a round that stops halfway has to be restarted whole, so
 * a step that only searched was never something a resume could honour.
 */
export const STEP_KINDS = ["plan", "retrieve", "synthesize", "support-gate"] as const;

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
