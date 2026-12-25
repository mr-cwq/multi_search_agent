import type { RunStatus } from "@msa/core/browser";

/**
 * The status vocabulary, in the one place a page says it.
 *
 * `Record<RunStatus, …>` rather than a lookup with a default: a status added to the
 * domain fails `pnpm typecheck` here, instead of arriving on a row as a blank chip
 * nobody notices. The English status stays visible in `title` and in the `data-`
 * attribute, so a screenshot still lines up with the log.
 */
export const RUN_STATUS_TEXT: Readonly<Record<RunStatus, string>> = {
  queued: "排队",
  running: "进行中",
  succeeded: "成功",
  degraded: "降级",
  failed: "失败",
  cancelled: "已取消",
};

/** Enough tone to colour a chip; not a theme system. */
export type Tone = "good" | "busy" | "bad" | "idle";

export const RUN_STATUS_TONE: Readonly<Record<RunStatus, Tone>> = {
  queued: "idle",
  running: "busy",
  succeeded: "good",
  degraded: "good",
  failed: "bad",
  cancelled: "idle",
};
