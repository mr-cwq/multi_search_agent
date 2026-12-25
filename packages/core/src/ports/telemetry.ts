import type { AppErrorCode } from "../domain/errors.js";

/**
 * Tracing, as the scheduler and the wiring see it: four shapes of work, each
 * wrapped around an async body.
 *
 * The port exists so that "a span happened" is never something a caller can
 * observe. A run does not read a span, branch on one or wait for one; the whole
 * surface is "run this and tell the span how it went", which is what lets the
 * default implementation be the identity function and the whole feature cost
 * nothing when no endpoint is configured (ADR-0024).
 *
 * The four wrappers are named for the four facts a reader of a trace wants to
 * see nested: a run contains steps, and a step contains the model calls and
 * page fetches it paid for.
 */

/** What a span should say about the thing it wrapped, when it ended. */
export interface SpanFacts {
  /** A closed value the domain already uses (`succeeded`, `failed`, `skipped`). */
  readonly outcome?: string;
  /** The reason, when the thing failed; the same code the event carries. */
  readonly code?: AppErrorCode;
}

/** How one body is described to its span once it returns. */
export type SpanDescription<T> = (value: T) => SpanFacts;

export interface RunSpanInfo {
  readonly runId: string;
}

export interface StepSpanInfo {
  readonly runId: string;
  readonly stepId: string;
  readonly kind: string;
}

export interface LlmCallSpanInfo {
  /**
   * The step that paid for the call, when the caller knows it. The runner mints
   * the id only as it works, so the wiring leaves it out; the call's parent span
   * already says which step it belongs to.
   */
  readonly stepId?: string | undefined;
  readonly model: string;
}

export interface FetchSpanInfo {
  /** The address asked for; a span may name a page, a log may not. */
  readonly target: string;
}

export interface Telemetry {
  /** Whether spans reach anywhere: false for the default, no-endpoint build. */
  readonly enabled: boolean;
  start(): Promise<void>;
  shutdown(): Promise<void>;
  withRun<T>(info: RunSpanInfo, fn: () => Promise<T>, describe?: SpanDescription<T>): Promise<T>;
  withStep<T>(info: StepSpanInfo, fn: () => Promise<T>, describe?: SpanDescription<T>): Promise<T>;
  withLlmCall<T>(
    info: LlmCallSpanInfo,
    fn: () => Promise<T>,
    describe?: SpanDescription<T>,
  ): Promise<T>;
  withFetch<T>(info: FetchSpanInfo, fn: () => Promise<T>, describe?: SpanDescription<T>): Promise<T>;
}
