import { UNSUPPORTED_REASONS, failuresOf, markdownOf } from "@msa/core/browser";
import type { AppErrorCode, Report, RunStatus, UnsupportedReason } from "@msa/core/browser";
import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent, ReactElement } from "react";

import type { Client } from "../api/client";
import type { Failure } from "../api/failure";
import { fetchReport } from "../api/report";
import type { ReportAnswer } from "../api/report";
import { fetchRunDetail } from "../api/run-detail";
import { AppLink } from "../app-link";
import { routeHref } from "../router";
import { RUN_STATUS_TEXT } from "../status-text";
import { FailureNotice } from "./FailureNotice";

import styles from "./ReportView.module.css";

/**
 * The run's product, read as structure rather than as Markdown.
 *
 * `markdownOf` renders this same report to Markdown, and that string is what a
 * reader copies. It is deliberately **not** what this page draws: Markdown in a
 * page is either rendered HTML (a sanitizer, an attack surface) or preformatted
 * text (a sense that the page is a terminal). So the page walks the document —
 * sections, then claims, then the numbers each claim cites — and the Markdown stays
 * an export, one click away.
 *
 * A number is a button because the number is a question ("what is `[2]`?"), and the
 * answer is the citation: its quote, where in its page the quote starts, and what
 * the verifier concluded about the page. One panel at a time, because two open
 * citations would be two answers to one question; Escape closes it and puts focus
 * back on the number that asked, so a keyboard reader is never orphaned.
 *
 * An uncited claim gets no badge. That is not a rendering shortcut: in a published
 * report it cannot happen (the gate refuses it), and drawing an empty badge would
 * teach a reader that a claim without evidence looks like a claim with one.
 */

type State =
  | { readonly kind: "loading" }
  | { readonly kind: "failed"; readonly answer: Extract<ReportAnswer, { kind: "failed" }> }
  | { readonly kind: "missing" }
  | { readonly kind: "report"; readonly report: Report };

export function ReportView({ id, client }: { readonly id: string; readonly client: Client }): ReactElement {
  const [state, setState] = useState<State>({ kind: "loading" });

  useEffect(() => {
    const controller = new AbortController();
    let live = true;

    setState({ kind: "loading" });

    void fetchReport(client, id, controller.signal).then((answer) => {
      if (!live) {
        return;
      }

      if (answer.kind === "report") {
        setState({ kind: "report", report: answer.report });
        return;
      }
      setState(answer.kind === "missing" ? { kind: "missing" } : { kind: "failed", answer });
    });

    return () => {
      live = false;
      controller.abort();
    };
  }, [client, id]);

  return (
    <section className={styles.section}>
      <p className={styles.back}>
        <AppLink href={routeHref({ name: "run", id })}>回到这条 run</AppLink>
      </p>

      {state.kind === "loading" ? (
        <p aria-busy="true" className={styles.loading}>
          正在读报告…
        </p>
      ) : null}
      {state.kind === "missing" ? <NotYet id={id} client={client} /> : null}
      {state.kind === "failed" ? <Unreadable failure={state.answer.failure} /> : null}
      {state.kind === "report" ? <Document id={id} report={state.report} /> : null}
    </section>
  );
}

/**
 * "No report" is four different sentences, and the page owes the reader the one that
 * applies.
 *
 * `GET /runs/:id/report` answers `404 E_REPORT_NOT_FOUND` for a run that is still
 * working, for one that failed before publishing, and for one that was cancelled —
 * the route cannot say which (its body is a code and a sentence written for an
 * operator). So the page reads the run itself, once, only in this case, and says:
 * still working → 「这一步还没有报告」 and a way back to the timeline; ended with a
 * failure code → 「这一步失败：<code>」 and no skeleton, because a skeleton would
 * draw the shape of a report that was refused.
 *
 * The second fetch is the honest price of knowing. Guessing from the 404 — "it is
 * still running" — would be wrong for every failed run, and a page that says "not
 * yet" about a run that will never finish is the one lie this stage cannot afford.
 */

type RunState =
  | { readonly kind: "checking" }
  | { readonly kind: "live"; readonly status: RunStatus }
  | { readonly kind: "ended"; readonly status: RunStatus; readonly code: AppErrorCode | null }
  | { readonly kind: "unknown"; readonly failure: Failure };

function NotYet({ id, client }: { readonly id: string; readonly client: Client }): ReactElement {
  const [state, setState] = useState<RunState>({ kind: "checking" });

  useEffect(() => {
    const controller = new AbortController();
    let live = true;

    setState({ kind: "checking" });

    void fetchRunDetail(client, id, controller.signal).then((loaded) => {
      if (!live) {
        return;
      }

      if (!loaded.ok) {
        setState({ kind: "unknown", failure: loaded.failure });
        return;
      }

      const { run, steps, events } = loaded.value;
      if (run.status === "queued" || run.status === "running") {
        setState({ kind: "live", status: run.status });
        return;
      }

      // The code that stopped this run is the last failed step's: `failuresOf` reads
      // it from the log, and the log is the answer to "why did nothing get published".
      const failures = failuresOf(steps, events);
      const code = failures.at(-1)?.code ?? null;

      setState({ kind: "ended", status: run.status, code });
    });

    return () => {
      live = false;
      controller.abort();
    };
  }, [client, id]);

  const back = (
    <p className={styles.back}>
      <AppLink href={routeHref({ name: "run", id })}>回到这条 run，看它跑到哪</AppLink>
    </p>
  );

  if (state.kind === "checking") {
    return (
      <p aria-busy="true" className={styles.loading}>
        正在看这条 run…
      </p>
    );
  }

  if (state.kind === "unknown") {
    return (
      <>
        <p className={styles.note}>读不出这条 run 的状态，所以不知道它有没有报告。</p>
        <FailureNotice failure={state.failure} />
        {back}
      </>
    );
  }

  if (state.kind === "live") {
    return (
      <>
        <p className={styles.note}>这一步还没有报告。</p>
        <p className={styles.fact}>
          它还在{RUN_STATUS_TEXT[state.status]}；报告要等它跑完才会出现在这里。
        </p>
        {back}
      </>
    );
  }

  if (state.code !== null) {
    return (
      <>
        <p className={styles.note}>这一步失败：{state.code}。</p>
        <p className={styles.fact}>
          {state.code === "E_NO_SUPPORTED_CLAIM"
            ? "报告闸门不发布一份没有任何断言站得住的报告，所以这里没有可读的报告——不是空的报告，是没有。"
            : "它没有走到发布报告那一步，所以这里没有可读的报告。"}
        </p>
        {back}
      </>
    );
  }

  return (
    <>
      <p className={styles.note}>这一步{RUN_STATUS_TEXT[state.status]}了，但库里没有它的报告。</p>
      {back}
    </>
  );
}

/**
 * A report that is there and cannot be read as one.
 *
 * The code comes first and the notice second: "库读不出来（E_STORE_CONFLICT）" is the
 * sentence a reader repeats, and the field paths under it are the diagnosis. A
 * refused body with no code says 「没有码」 rather than printing nothing — an empty
 * pair of parentheses reads like a template that failed.
 */
function Unreadable({ failure }: { readonly failure: Failure }): ReactElement {
  const code =
    failure.kind === "refused" ? (failure.code ?? "没有码") : failure.kind === "contract" ? "契约不符" : "连不上";

  return (
    <>
      <p className={styles.note}>库读不出来（{code}）。</p>
      <FailureNotice failure={failure} />
    </>
  );
}

/**
 * What the verifier concluded about a citation's page.
 *
 * `null` is an answer, not a missing one: S3 chose not to probe pages before
 * publishing (a live request per citation would make a report depend on the network
 * being up at the time it is read), so "未探活" is the honest sentence. Saying
 * "不可达" for `null` would be inventing a failure nobody observed.
 */
function reachableText(reachable: boolean | null): string {
  if (reachable === null) {
    return "未探活";
  }

  return reachable ? "探活通过" : "探活失败：这一页已经取不到了";
}

/**
 * Which side of the pipeline a refusal blames.
 *
 * `no_citation` and `missing_evidence` are the model's: it wrote a sentence and did
 * not (or could not) point at anything the store holds. `offset_mismatch` and
 * `source_gone` are the library's: the evidence was cited, and the store disagrees
 * about where it is or whether it still exists. The two families get two colours
 * because they ask for two different repairs — a better synthesis, or a refetch —
 * and a page that painted all four red would be telling a reader to do one thing.
 */
const MODEL_SIDE_REASONS: ReadonlySet<UnsupportedReason> = new Set(["no_citation", "missing_evidence"]);

/**
 * A `Record` over the union, so a fifth reason is a compile error here: a code the
 * page does not have a sentence for is a code the page cannot explain.
 */
const REASON_TEXT: Readonly<Record<UnsupportedReason, string>> = {
  no_citation: "没给出来处",
  missing_evidence: "引的证据不在库里",
  offset_mismatch: "引的位置对不上库里的记录",
  source_gone: "引的页面已经不在库里了",
};

/**
 * The report's numbers, and the one number that is not a percentage.
 *
 * `citationResolved / citationOffered` is shown as `x / y` next to the percentage,
 * because the percentage alone cannot say whether four of four resolved or four of
 * four hundred did. The percent is `1` when nothing was offered — that is the gate's
 * own convention (an empty set has no failed member) — and printing `100%` for it
 * would be the page congratulating a report that cited nothing. So `offered === 0`
 * gets a sentence: 「没有断言给出来处」.
 *
 * Each reason's bar is its share of the cut claims. A reason with zero is a row with
 * a zero and no bar: a bar of width zero reads as a rendered fact when the fact is
 * that nothing happened.
 */
function Metrics({ report }: { readonly report: Report }): ReactElement {
  const { stats } = report;
  const share = stats.citationOffered === 0 ? null : `${String(Math.round(stats.citationResolveRatio * 100))}%`;

  return (
    <>
      <dl className={styles.metrics}>
        <div className={styles.metric}>
          <dt>断言</dt>
          <dd>{String(stats.claimsTotal)}</dd>
        </div>
        <div className={styles.metric}>
          <dt>来处解析</dt>
          <dd>
            <span className={styles.ratio}>
              {String(stats.citationResolved)} / {String(stats.citationOffered)}
            </span>
            <span className={styles.percent}>{share ?? "没有断言给出来处"}</span>
          </dd>
        </div>
        <div className={styles.metric}>
          <dt>未被支撑</dt>
          <dd>{String(stats.unsupportedTotal)}</dd>
        </div>
      </dl>

      <ul className={styles.distribution} aria-label="未被支撑的原因分布">
        {UNSUPPORTED_REASONS.map((reason) => {
          const count = stats.byReason[reason];
          const width =
            count === 0 || stats.unsupportedTotal === 0 ? null : `${String((count / stats.unsupportedTotal) * 100)}%`;

          return (
            <li
              key={reason}
              className={styles.reasonRow}
              data-family={MODEL_SIDE_REASONS.has(reason) ? "model" : "library"}
            >
              <span className={styles.reasonName}>{REASON_TEXT[reason]}</span>
              <span className={styles.reasonCount}>{String(count)}</span>
              {width === null ? null : (
                <span className={styles.barTrack} aria-hidden="true">
                  <span className={styles.bar} style={{ width }} />
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}

/**
 * The refusals, as a banner above the supported text rather than a footnote below it.
 *
 * A report is read for its claims; the claims that were cut are the reason to trust
 * the rest, and burying them under the references would be the one thing this stage
 * exists to prevent — a reader who never learns that four sentences were dropped is
 * reading a report that only claims to be gated.
 *
 * Collapsed by default: the count is the fact, the list is the diagnosis.
 */
function Refusals({ report }: { readonly report: Report }): ReactElement | null {
  const [expanded, setExpanded] = useState(false);
  const count = report.unsupported.length;

  if (count === 0) {
    return null;
  }

  return (
    <section className={styles.banner} aria-labelledby="refusals-title">
      <div className={styles.bannerHead}>
        <h3 id="refusals-title" className={styles.bannerTitle}>
          {String(count)} 条断言未被支撑
        </h3>
        <button
          type="button"
          className={styles.toggle}
          aria-expanded={expanded}
          aria-controls="refusals-list"
          onClick={() => {
            setExpanded((current) => !current);
          }}
        >
          {expanded ? "收起" : `展开这 ${String(count)} 条`}
        </button>
      </div>

      {expanded ? (
        <ul id="refusals-list" className={styles.refusals} aria-label="未被支撑的断言">
          {report.unsupported.map((refusal, index) => (
            <li
              key={`${refusal.section}/${String(index)}`}
              className={styles.refusal}
              data-family={MODEL_SIDE_REASONS.has(refusal.reason) ? "model" : "library"}
            >
              <p className={styles.refusalText}>{refusal.text}</p>
              <p className={styles.refusalFacts}>
                <span className={styles.refusalTag}>
                  原因：{REASON_TEXT[refusal.reason]}（{refusal.reason}）
                </span>
                <span className={styles.refusalTag}>小节：{refusal.section}</span>
                <span className={styles.refusalTag}>
                  cites：{refusal.cites.length === 0 ? "无" : refusal.cites.map((n) => `[${String(n)}]`).join(" ")}
                </span>
              </p>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

/**
 * The two ways out of this page: the Markdown a reader pastes, and the JSON a
 * machine reads.
 *
 * Both are the same report the gate published — `markdownOf` is the function the CLI
 * prints with, and the download is the route's own body, which is `reportJsonOf`'s
 * string. Neither is assembled here, so a copy cannot disagree with `msa run report`.
 *
 * The clipboard can refuse: a browser without permission, a page not focused, a
 * sandbox. When it does, the Markdown appears in a textarea the reader can select —
 * a fallback that is a place to copy from rather than a second code path that
 * formats the report differently.
 */
function Exports({ id, report }: { readonly id: string; readonly report: Report }): ReactElement {
  const [copy, setCopy] = useState<{ readonly kind: "idle" | "copied" } | { readonly kind: "manual" }>({
    kind: "idle",
  });

  const onCopy = (): void => {
    const text = markdownOf(report);

    void (async () => {
      try {
        await navigator.clipboard.writeText(text);
        setCopy({ kind: "copied" });
      } catch {
        setCopy({ kind: "manual" });
      }
    })();
  };

  return (
    <footer className={styles.exports}>
      <div className={styles.exportRow}>
        <button type="button" className={styles.toggle} onClick={onCopy}>
          复制 Markdown
        </button>
        {/* A plain link with `download`: the browser fetches the route and names the
         * file. Fetching it here and building a blob would be a second reader of the
         * same bytes, and a second place for the filename to be wrong. */}
        <a
          className={styles.download}
          href={`/runs/${encodeURIComponent(id)}/report`}
          download={`run-${id}-report.json`}
        >
          下载 JSON
        </a>
        {copy.kind === "copied" ? <span className={styles.fact}>已复制</span> : null}
        {copy.kind === "manual" ? (
          <span className={styles.fact}>复制没成功；下面这段可以手动选走。</span>
        ) : null}
      </div>

      {copy.kind === "manual" ? (
        <textarea
          className={styles.manual}
          aria-label="报告的 Markdown"
          readOnly
          value={markdownOf(report)}
          rows={8}
        />
      ) : null}
    </footer>
  );
}

function Document({ id, report }: { readonly id: string; readonly report: Report }): ReactElement {
  const [open, setOpen] = useState<number | null>(null);
  /**
   * The badge that opened the panel, held as an element rather than as "the badge
   * for N". A report may cite `[2]` on two claims, and restoring focus to the other
   * `[2]` would move a keyboard reader to a line they never left.
   */
  const opener = useRef<HTMLButtonElement | null>(null);
  const closeButton = useRef<HTMLButtonElement | null>(null);

  const citation = open === null ? null : (report.citations.find((entry) => entry.n === open) ?? null);

  useEffect(() => {
    if (open !== null) {
      closeButton.current?.focus();
    }
  }, [open]);

  const close = (): void => {
    setOpen(null);
    // The badge is always rendered, so this lands even though the panel is unmounting
    // in the same tick — a reader who pressed Escape is back where they were.
    opener.current?.focus();
  };

  const onPanelKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    }
  };

  return (
    <div className={styles.document} data-open={open !== null}>
      <div>
        <h2 className={styles.heading}>{report.title}</h2>

        <Metrics report={report} />
        <Refusals report={report} />

        {report.sections.map((section) => (
          <section key={section.title} className={styles.sectionBlock}>
            <h3 className={styles.sectionTitle}>{section.title}</h3>
            <ul className={styles.claims}>
              {section.claims.map((claim) => (
                <li key={claim.id} className={styles.claim}>
                  <span className={styles.claimText}>{claim.text}</span>
                  {claim.citations.length === 0 ? null : (
                    <span className={styles.badges}>
                      {claim.citations.map((n) => (
                        <button
                          key={n}
                          type="button"
                          className={styles.badgeButton}
                          aria-label={`引用 ${String(n)}`}
                          aria-expanded={open === n}
                          aria-controls="citation-panel"
                          onClick={(event) => {
                            opener.current = event.currentTarget;
                            setOpen((current) => (current === n ? null : n));
                          }}
                        >
                          [{String(n)}]
                        </button>
                      ))}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </section>
        ))}
        <Exports id={id} report={report} />
      </div>

      {open === null ? null : (
        <aside
          id="citation-panel"
          className={styles.panel}
          aria-label={`引用 ${String(open)}`}
          onKeyDown={onPanelKeyDown}
        >
          {citation === null ? (
            <p className={styles.fact}>这份报告里没有编号 {String(open)} 的引用。</p>
          ) : (
            <>
              <div className={styles.panelHead}>
                <h3 className={styles.panelTitle}>引用 [{String(citation.n)}]</h3>
                <button
                  ref={closeButton}
                  type="button"
                  className={styles.close}
                  aria-label="收起引用"
                  onClick={close}
                >
                  收起
                </button>
              </div>
              {/* `quote` is the page's own words: a text node, never markup. */}
              <blockquote className={styles.quote}>{citation.quote}</blockquote>
              <div className={styles.source}>
                {/* `url` is untrusted too — a `javascript:` URL in an anchor would be
                 * the one click this page must not offer, so it is printed, not linked. */}
                <p className={styles.sourceUrl}>{citation.url}</p>
                <p className={styles.fact}>
                  在页面的第 {String(citation.offset)} 个字符处
                </p>
                <p className={styles.fact}>{reachableText(citation.reachable)}</p>
              </div>
            </>
          )}
        </aside>
      )}
    </div>
  );
}
