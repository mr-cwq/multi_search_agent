import type { RunStatus } from "@msa/core/browser";
import type { ReactElement } from "react";

import type { LiveKind } from "../live/follow";
import { RUN_STATUS_TEXT, RUN_STATUS_TONE } from "../status-text";

import styles from "./LiveBanner.module.css";

/**
 * One sentence about whether the page is still listening.
 *
 * Three states, and the difference between them is what a reader needs: the run is
 * still growing, this page gave up on it, or it ended. The middle one is the one a
 * page is tempted to fake — a dead stream left looking live — so it says so and offers
 * the only two ways forward: reconnect, or read the raw JSON.
 *
 * `degraded` is not a warning. It is a run that finished and chose a concession over a
 * failure, so the wording is the outcome's own status word and the colour is the
 * neutral tone (see {@link bannerTone}); a red banner would make an expected degradation
 * look like something that went wrong.
 */

/** `aria-live` belongs to this banner and nowhere else on the page. */
export const BANNER_LIVE = "polite";

/**
 * The tone a closed banner takes from its status, with one override.
 *
 * `RUN_STATUS_TONE` calls `degraded` "good" because on a list it is a run that finished.
 * Here the banner is reporting an *outcome*, and "good" would read as a verdict — so the
 * one status that is neither success nor failure gets the neutral tone, and the sentence
 * beside it says what happened.
 */
function bannerTone(status: RunStatus): string {
  return status === "degraded" ? "idle" : RUN_STATUS_TONE[status];
}

export function LiveBanner({
  kind,
  received,
  status,
  id,
  onReconnect,
}: {
  readonly kind: LiveKind;
  readonly received: number;
  readonly status: RunStatus;
  readonly id: string;
  readonly onReconnect: () => void;
}): ReactElement {
  return (
    <section
      className={styles.banner}
      data-kind={kind}
      data-tone={bannerTone(status)}
      role="status"
      aria-live={BANNER_LIVE}
    >
      {kind === "open" ? (
        <p className={styles.line}>
          <strong>正在追</strong>
          <span className={styles.count}>{`已收到 ${String(received)} 条`}</span>
          <span className={styles.note}>这一页开着，新事件会自己长出来。</span>
        </p>
      ) : null}

      {kind === "gaveUp" ? (
        <p className={styles.line}>
          <strong>已停止重试</strong>
          <button type="button" className={styles.reconnect} onClick={onReconnect}>
            点此重连
          </button>
          {/* A plain anchor, not `AppLink`: this one leaves the page for the API's
           * own JSON, which is what an operator wants when a stream stops. */}
          <a className={styles.raw} href={`/runs/${encodeURIComponent(id)}`}>
            原始 JSON
          </a>
        </p>
      ) : null}

      {kind === "closed" ? (
        <p className={styles.line}>
          <strong>{`已结束：${RUN_STATUS_TEXT[status]}`}</strong>
          <span className={styles.note}>
            {status === "degraded"
              ? "这次降级是有意的让步，不是故障。日志里每个代价都有原因。"
              : "这一条 run 的日志到此为止，下面的时间线是全部。"}
          </span>
        </p>
      ) : null}
    </section>
  );
}
