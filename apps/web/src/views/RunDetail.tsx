import { describeEvent, failuresOf, stepTimingsOf } from "@msa/core/browser";
import type { RunEvent, RunStatus, Step, StepFailure, StepTiming } from "@msa/core/browser";
import { useEffect, useRef, useState } from "react";
import type { ReactElement } from "react";

import type { Client } from "../api/client";
import type { Failure } from "../api/failure";
import { fetchRunDetail } from "../api/run-detail";
import type { RunDetailBody } from "../api/run-detail";
import { AppLink } from "../app-link";
import { formatInstant } from "../format";
import { browserSource, follow } from "../live/follow";
import type { LiveSource, LiveView } from "../live/follow";
import { routeHref } from "../router";
import { RUN_STATUS_TEXT, RUN_STATUS_TONE } from "../status-text";
import { FailureNotice } from "./FailureNotice";
import { LiveBanner } from "./LiveBanner";

import styles from "./RunDetail.module.css";

/**
 * Where one run is read: what it was asked, how long each step took, what failed, and
 * the log itself.
 *
 * Three groups of facts, and each has exactly one source of truth in this repository:
 *
 * - **The timeline is `describeEvent`, not a second formatter.** Every `<li>` holds the
 *   string `msa inspect` prints, character for character, because it is the same
 *   function. A page that wrote its own line would be the second opinion about what a
 *   log line is — and the first time they disagreed, nobody would know which to believe.
 * - **The durations are `stepTimingsOf`, which knows the difference between "no time"
 *   and "zero time".** A step with no `step.ended` has no duration; drawing it as a bar
 *   of width zero would be a claim that it took no time at all.
 * - **The failures are `failuresOf`**, the same list `msa inspect failures` prints, with
 *   the code each failure ended with.
 *
 * What is *not* here is the report: a run's answer, its claims and its citations are S6's
 * page. This one ends at the log.
 *
 * The page also listens. After the snapshot lands, `follow` opens the stream at that
 * cursor and folds every frame through the reducer beside it, so the timeline grows in
 * place and the banner can say whether this page is still listening (S7). The snapshot is
 * re-read when a person clicks "reconnect", because a stream that gave up gave up on a
 * connection, not on the run.
 */

type State =
  | { readonly kind: "loading" }
  | { readonly kind: "failed"; readonly failure: Failure }
  | { readonly kind: "detail"; readonly body: RunDetailBody };

export function RunDetail({
  id,
  client,
  open = browserSource,
}: {
  readonly id: string;
  readonly client: Client;
  /** How the stream is opened. In a page: the browser's `EventSource`. In a test: a fake. */
  readonly open?: (url: string) => LiveSource;
}): ReactElement {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [live, setLive] = useState<LiveView | null>(null);
  // Bumped by "reconnect": the load effect runs again, and the new snapshot re-opens the
  // stream at the cursor it arrived with.
  const [epoch, setEpoch] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let listening = true;

    setState({ kind: "loading" });

    void fetchRunDetail(client, id, controller.signal).then((loaded) => {
      if (!listening) {
        return;
      }

      setState(loaded.ok ? { kind: "detail", body: loaded.value } : { kind: "failed", failure: loaded.failure });
    });

    return () => {
      listening = false;
      controller.abort();
    };
  }, [client, id, epoch]);

  useEffect(() => {
    if (state.kind !== "detail") {
      return;
    }

    // The cursor is the browser's job: `EventSource` sends `Last-Event-ID` by itself on a
    // reconnect, and the first request reads the whole log — which the reducer then trims
    // to what the snapshot did not already have. So the URL carries no cursor.
    const follower = follow({
      snapshot: { events: state.body.events, lastSeq: state.body.lastSeq },
      url: () => `/runs/${encodeURIComponent(id)}/events`,
      open,
      onChange: setLive,
    });

    return () => {
      follower.stop();
      setLive(null);
    };
    // `epoch` is deliberately not a dependency: a reconnect already changes `state` (the
    // snapshot is re-read), and depending on both opened a third stream in the window
    // between the bump and the response.
  }, [state, id, open]);

  return (
    <section className={styles.section}>
      <p className={styles.back}>
        <AppLink href={routeHref({ name: "runs" })}>回到列表</AppLink>
        <span> · </span>
        {/* The run's product is one address further: what this run was asking and
         * what it answered are different questions with different pages. */}
        <AppLink href={routeHref({ name: "report", id })}>这条 run 的报告</AppLink>
      </p>
      <h2 className={styles.heading}>一条 run</h2>

      {state.kind === "loading" ? (
        <p aria-busy="true" className={styles.loading}>
          正在读…
        </p>
      ) : null}
      {state.kind === "failed" ? <DetailFailure failure={state.failure} id={id} /> : null}
      {state.kind === "detail" ? (
        <Detail
          body={state.body}
          live={live}
          id={id}
          onReconnect={() => {
            setEpoch((count) => count + 1);
          }}
        />
      ) : null}
    </section>
  );
}

/**
 * A run that is not there is not an internal error.
 *
 * `GET /runs/:id` answers 404 with `E_STORE_NOT_FOUND`, whose category is `notfound`, and
 * that category is the whole test: a page that looked for the code would need a new
 * branch the day the store grows a second "not found" code, while the category is the
 * class the registry already keeps. Anything else — a contract drift, a refused write, an
 * unreachable API — goes to the shared notice.
 */
function DetailFailure({ failure, id }: { readonly failure: Failure; readonly id: string }): ReactElement {
  if (failure.kind === "refused" && failure.category === "notfound") {
    return (
      <section className={styles.missing}>
        <p className={styles.missingSentence}>没有这一条。</p>
        <p className={styles.missingNote}>
          这台机器的库里没有 id 为 <code>{id}</code> 的 run。它可能被删了，也可能从来没过——
          <code>msa runs</code> 能列出真的有的那些。
        </p>
      </section>
    );
  }

  return <FailureNotice failure={failure} />;
}

function Detail({
  body,
  live,
  id,
  onReconnect,
}: {
  readonly body: RunDetailBody;
  readonly live: LiveView | null;
  readonly id: string;
  readonly onReconnect: () => void;
}): ReactElement {
  // The live timeline wins once it exists: it starts as the snapshot and only ever grows,
  // so the other two blocks keep reading the same log the rest of the page does.
  const events = live?.state.events ?? body.events;
  const lastSeq = live?.state.lastSeen ?? body.lastSeq;
  const run = body.run;
  const status = statusOf(events, run.status);
  const instant = formatInstant(run.createdAt);
  const failures = failuresOf(body.steps, events);
  const timings = stepTimingsOf(body.steps, events);

  return (
    <>
      {live === null ? null : (
        <LiveBanner
          kind={live.status.kind}
          received={live.status.received}
          status={status}
          id={id}
          onReconnect={onReconnect}
        />
      )}

      <h3 className={styles.question}>{run.question}</h3>

      <dl className={styles.facts}>
        <div className={styles.fact}>
          <dt>状态</dt>
          <dd>
            <span className={styles.chip} data-tone={RUN_STATUS_TONE[status]} data-status={status}>
              {RUN_STATUS_TEXT[status]}
            </span>
          </dd>
        </div>
        <div className={styles.fact}>
          <dt>创建时间 (UTC)</dt>
          <dd>
            <time dateTime={instant.iso}>{instant.text}</time>
          </dd>
        </div>
        <div className={styles.fact}>
          <dt>日志</dt>
          <dd>
            {events.length} 条事件，最后一条 seq {lastSeq}
          </dd>
        </div>
        <div className={styles.fact}>
          <dt>id</dt>
          <dd>
            <code>{run.id}</code>
          </dd>
        </div>
      </dl>

      {/* Failures first: a reader who arrives at a failed run is looking for this and
       * would otherwise scroll past the whole log to find it. */}
      {failures.length > 0 ? <FailureBlock failures={failures} /> : null}

      <StepsTable steps={body.steps} timings={timings} />

      <Timeline events={events} />
    </>
  );
}

/**
 * The run's status as the log's last word says it.
 *
 * The snapshot's own status is the fallback, not the answer: a run that finishes while the
 * page is open reports it in a `run.status` event, and a chip that kept saying "进行中"
 * after the outcome arrived would be the one thing on this page that is out of date.
 */
function statusOf(events: readonly RunEvent[], fallback: RunStatus): RunStatus {
  for (const event of [...events].reverse()) {
    if (event.payload.type === "run.status") {
      return event.payload.status;
    }
  }

  return fallback;
}

function FailureBlock({ failures }: { readonly failures: readonly StepFailure[] }): ReactElement {
  return (
    <section className={styles.failures}>
      <h3 className={styles.subheading}>{`失败 ${String(failures.length)} 处`}</h3>
      <ul className={styles.failureList}>
        {failures.map((failure) => {
          const instant = formatInstant(failure.at);

          return (
            <li key={failure.stepId} className={styles.failure} data-step-id={failure.stepId}>
              <p className={styles.failureHead}>
                <code>{failure.stepId}</code>
                <span className={styles.failureKind}>{failure.kind}</span>
                {/* The code is the point of the block: an operator greps it, and a
                 * failure without one says so instead of looking like a clean run. */}
                <code className={styles.code} data-code={failure.code ?? ""}>
                  {failure.code ?? "（无错误码）"}
                </code>
              </p>
              <p className={styles.failureMeta}>
                第 {failure.attempts} 次尝试 · <time dateTime={instant.iso}>{instant.text}</time>
              </p>
              {failure.detail === undefined ? null : <p className={styles.failureDetail}>{failure.detail}</p>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function StepsTable({
  steps,
  timings,
}: {
  readonly steps: readonly Step[];
  readonly timings: readonly StepTiming[];
}): ReactElement {
  if (steps.length === 0) {
    return (
      <section className={styles.steps}>
        <h3 className={styles.subheading}>步骤</h3>
        <p className={styles.empty}>这一条 run 还没有任何步骤。</p>
      </section>
    );
  }

  // The bar is a share of the slowest step, not of the run: the question a reader has is
  // "which of these was expensive", and a 30-second run whose longest step is 200ms
  // would draw five invisible slivers against the run's own length.
  const longest = timings.reduce((max, timing) => Math.max(max, timing.ms ?? 0), 0);
  const byStep = new Map(timings.map((timing) => [timing.stepId, timing]));

  return (
    <section className={styles.steps}>
      <h3 className={styles.subheading}>步骤</h3>
      <table className={styles.table}>
        <thead>
          <tr>
            <th scope="col">步骤</th>
            <th scope="col">种类</th>
            <th scope="col">状态</th>
            <th scope="col" className={styles.number}>
              尝试
            </th>
            <th scope="col">耗时</th>
          </tr>
        </thead>
        <tbody>
          {steps.map((step) => {
            const timing = byStep.get(step.id);
            const ms = timing?.ms ?? null;

            return (
              <tr key={step.id} data-step-id={step.id}>
                <td>
                  <code>{step.id}</code>
                </td>
                <td>{step.kind}</td>
                <td data-status={step.status}>{step.status}</td>
                <td className={styles.number}>{step.attempts}</td>
                <td className={styles.duration} data-ms={ms === null ? "" : String(ms)}>
                  {ms === null ? (
                    // No `step.ended` in the log: no duration. Not zero — a zero-width
                    // bar would be a measurement nobody took.
                    <span className={styles.noDuration}>无时长</span>
                  ) : (
                    <>
                      <span
                        className={styles.bar}
                        style={{ width: `${String(share(ms, longest))}%` }}
                        aria-hidden="true"
                      />
                      <span className={styles.ms}>{`${String(ms)} ms`}</span>
                    </>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

/** A bar's width in percent. The slowest step fills the column; the rest are in proportion. */
function share(ms: number, longest: number): number {
  if (longest <= 0) {
    return 0;
  }

  // A visible floor, so a fast step is a short bar rather than an absence that reads as
  // "no data".
  return Math.max((ms / longest) * 100, 2);
}

/** A reader within this many pixels of the end is at the end. */
const STICK_SLACK_PX = 8;

function Timeline({ events }: { readonly events: readonly RunEvent[] }): ReactElement {
  const list = useRef<HTMLOListElement | null>(null);
  const known = useRef(new Set<number>());
  // The timeline follows the browser window; a page that jumped to the newest line while
  // somebody was reading an older one would undo the scroll they just made.
  const atBottom = useRef(true);
  // False until the snapshot has been through once: those lines were on the page before
  // the page was listening, so marking them would claim they arrived while it watched.
  const mounted = useRef(false);
  const [fresh, setFresh] = useState<readonly number[]>([]);

  useEffect(() => {
    const arrived = events.filter((event) => !known.current.has(event.seq)).map((event) => event.seq);
    for (const event of events) {
      known.current.add(event.seq);
    }

    if (!mounted.current) {
      mounted.current = true;

      return;
    }

    // The mark comes off when its animation ends. No timer: `animation-duration: 0ms`
    // still fires `animationend`, so a reduced-motion reader is served by the same path,
    // and a fallback timer would only decide the mark's lifetime twice — once by the
    // animation and once by a number that has nothing to do with what the reader saw.
    setFresh(arrived);
  }, [events]);

  useEffect(() => {
    const element = list.current;

    if (element === null || !atBottom.current) {
      return;
    }

    element.scrollTop = element.scrollHeight;
  }, [events]);

  return (
    <section className={styles.timeline}>
      <h3 className={styles.subheading}>日志</h3>
      {events.length === 0 ? (
        <p className={styles.empty}>这一条 run 的日志是空的。</p>
      ) : (
        // `aria-live="off"` is deliberate: the list changes on every frame, and a screen
        // reader narrating each line would bury the banner — the one thing on this page
        // worth announcing. S8 re-checks that the attribute is here and there.
        <ol
          ref={list}
          className={styles.lines}
          aria-label="日志"
          aria-live="off"
          onScroll={() => {
            const element = list.current;

            if (element !== null) {
              atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight <= STICK_SLACK_PX;
            }
          }}
        >
          {events.map((event) => (
            <li
              key={event.eventId}
              className={styles.line}
              data-seq={event.seq}
              {...(fresh.includes(event.seq) ? { "data-fresh": "true" } : {})}
              onAnimationEnd={() => {
                // An `animationend` on a row that is not marked is the common case (every
                // row keeps the handler), so the updater returns the same array when there
                // is nothing to take off — a new empty array would re-render the whole log.
                setFresh((current) => (current.includes(event.seq) ? current.filter((seq) => seq !== event.seq) : current));
              }}
            >
              <code>{describeEvent(event)}</code>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
