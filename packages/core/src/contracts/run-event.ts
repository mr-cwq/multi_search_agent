import { z } from "zod";

import { APP_ERROR_CODES } from "../domain/errors.js";
import type { AppError } from "../domain/errors.js";
import type { CounterSample, HistogramSample } from "../domain/metrics.js";
import type { Result } from "../domain/result.js";
import { STEP_REOPEN_CAUSES, DEGRADE_REASONS, RETRY_CLASSES, STEP_OUTCOMES } from "../domain/run-event.js";
import type {
  RunCreatedPayload,
  RunDegradedPayload,
  RunEvent,
  RunEventPayload,
  RunHeartbeatPayload,
  RunMetricsPayload,
  RunStatusPayload,
  StepCreatedPayload,
  StepEndedPayload,
  StepRetriedPayload,
  StepReopenedPayload,
  StepStatusPayload,
} from "../domain/run-event.js";
import type { Usage } from "../domain/usage.js";

import { parseWithSchema } from "./parse.js";
import { ReportStatsSchema } from "./report.js";
import { RunSchema, StepSchema } from "./run.js";

/**
 * The event payloads as contracts, the same way a Run or a Step is one:
 * `satisfies z.ZodType<…>` is the anti-drift hinge, so adding a field to the
 * domain without adding it here (or the reverse) fails `pnpm typecheck`.
 *
 * The union is discriminated on `type`, which is what lets a reader that meets
 * a payload from a newer build say so instead of guessing.
 */

export const UsageSchema = z
  .object({
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    microUsd: z.number().int().nonnegative(),
  })
  .strict() satisfies z.ZodType<Usage>;

export const RunCreatedPayloadSchema = z
  .object({ type: z.literal("run.created"), run: RunSchema })
  .strict() satisfies z.ZodType<RunCreatedPayload>;

export const RunStatusPayloadSchema = z
  .object({ type: z.literal("run.status"), status: RunSchema.shape.status })
  .strict() satisfies z.ZodType<RunStatusPayload>;

export const StepCreatedPayloadSchema = z
  .object({ type: z.literal("step.created"), step: StepSchema })
  .strict() satisfies z.ZodType<StepCreatedPayload>;

export const StepStatusPayloadSchema = z
  .object({
    type: z.literal("step.status"),
    stepId: z.string().min(1),
    status: StepSchema.shape.status,
    attempts: z.number().int().nonnegative(),
  })
  .strict() satisfies z.ZodType<StepStatusPayload>;

export const StepEndedPayloadSchema = z
  .object({
    type: z.literal("step.ended"),
    stepId: z.string().min(1),
    outcome: z.enum(STEP_OUTCOMES),
    code: z.enum(APP_ERROR_CODES).optional(),
    attempts: z.number().int().min(1),
    usage: UsageSchema.optional(),
    outputHash: z.string().min(1).optional(),
    pricingVersion: z.string().min(1).optional(),
    detail: z.string().min(1).optional(),
    stats: ReportStatsSchema.optional(),
  })
  .strict() satisfies z.ZodType<StepEndedPayload>;

export const StepRetriedPayloadSchema = z
  .object({
    type: z.literal("step.retried"),
    stepId: z.string().min(1),
    attempt: z.number().int().min(2),
    retryClass: z.enum(RETRY_CLASSES),
    delayMs: z.number().int().nonnegative(),
    cause: z.string().min(1),
  })
  .strict() satisfies z.ZodType<StepRetriedPayload>;

export const StepReopenedPayloadSchema = z
  .object({
    type: z.literal("step.reopened"),
    stepId: z.string().min(1),
    attempt: z.number().int().min(2),
    // A closed list, because the cause is a metric label: free text would grow a
    // series per spelling, and an unknown one is a contract violation, not data.
    cause: z.enum(STEP_REOPEN_CAUSES),
  })
  .strict() satisfies z.ZodType<StepReopenedPayload>;

export const RunDegradedPayloadSchema = z
  .object({
    type: z.literal("run.degraded"),
    reason: z.enum(DEGRADE_REASONS),
    atRound: z.number().int().nonnegative(),
    detail: z.string(),
  })
  .strict() satisfies z.ZodType<RunDegradedPayload>;

export const RunHeartbeatPayloadSchema = z
  .object({
    type: z.literal("run.heartbeat"),
    at: z.number().int().nonnegative(),
  })
  .strict() satisfies z.ZodType<RunHeartbeatPayload>;

/** Labels are a closed map of strings; the family name rules are the fold's, not the schema's. */
const MetricLabelsSchema = z.record(z.string().min(1), z.string());

export const CounterSampleSchema = z
  .object({
    family: z.string().min(1),
    labels: MetricLabelsSchema,
    value: z.number().nonnegative(),
  })
  .strict() satisfies z.ZodType<CounterSample>;

export const HistogramSampleSchema = z
  .object({
    family: z.string().min(1),
    labels: MetricLabelsSchema,
    bounds: z.array(z.number()).min(1),
    bucketCounts: z.array(z.number().int().nonnegative()).min(1),
    sum: z.number().nonnegative(),
    count: z.number().int().nonnegative(),
  })
  .strict() satisfies z.ZodType<HistogramSample>;

export const RunMetricsPayloadSchema = z
  .object({
    type: z.literal("run.metrics"),
    counters: z.array(CounterSampleSchema),
    histograms: z.array(HistogramSampleSchema),
  })
  .strict() satisfies z.ZodType<RunMetricsPayload>;

export const RunEventPayloadSchema = z.discriminatedUnion("type", [
  RunCreatedPayloadSchema,
  RunStatusPayloadSchema,
  StepCreatedPayloadSchema,
  StepStatusPayloadSchema,
  StepEndedPayloadSchema,
  StepRetriedPayloadSchema,
  StepReopenedPayloadSchema,
  RunDegradedPayloadSchema,
  RunHeartbeatPayloadSchema,
  RunMetricsPayloadSchema,
]) satisfies z.ZodType<RunEventPayload>;

/** Every type the union above covers; the contract test holds it against `RUN_EVENT_TYPES`. */
export const CONTRACTED_EVENT_TYPES: readonly string[] = RunEventPayloadSchema.options.map(
  (option) => option.shape.type.value,
);

export function parseRunEventPayload(input: unknown): Result<RunEventPayload, AppError> {
  return parseWithSchema(RunEventPayloadSchema, "run event payload", input);
}

/**
 * One line of a run's log, as `GET /runs/:id` hands it over: the draft plus what the
 * store assigned.
 *
 * A browser reads the timeline out of this and hands every event to `describeEvent`,
 * which is the whole reason the envelope has a schema at all: a page that validated
 * only the payload would print a line whose `seq` or `at` was missing.
 */
export const RunEventSchema = z
  .object({
    eventId: z.string().min(1),
    at: z.number().int().nonnegative(),
    runId: z.string().min(1),
    seq: z.number().int().min(1),
    payload: RunEventPayloadSchema,
  })
  .strict() satisfies z.ZodType<RunEvent>;
