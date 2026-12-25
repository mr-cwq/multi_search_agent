import type { Report } from "@msa/core/browser";
import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent, ReactElement } from "react";

import type { Client } from "../api/client";
import { fetchReport } from "../api/report";
import type { ReportAnswer } from "../api/report";
import { AppLink } from "../app-link";
import { routeHref } from "../router";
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
      {state.kind === "missing" ? <p className={styles.note}>这条 run 还没有报告。</p> : null}
      {state.kind === "failed" ? <FailureNotice failure={state.answer.failure} /> : null}
      {state.kind === "report" ? <Document report={state.report} /> : null}
    </section>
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

function Document({ report }: { readonly report: Report }): ReactElement {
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
        <p className={styles.lede}>
          {String(report.stats.claimsTotal)} 条断言立得住，{String(report.stats.unsupportedTotal)} 条没立住。
        </p>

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
