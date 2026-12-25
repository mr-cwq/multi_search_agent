import type { Report } from "@msa/core/browser";
import { useEffect, useState } from "react";
import type { ReactElement } from "react";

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
 * a export, one click away.
 *
 * The badges are the whole of "凭什么" in this ticket: every claim shows the
 * numbers it rests on, exactly as the report numbered them, so the same report
 * printed by `msa` and read here names the same citation `[2]`.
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
      {state.kind === "missing" ? (
        <p className={styles.note}>这条 run 还没有报告。</p>
      ) : null}
      {state.kind === "failed" ? <FailureNotice failure={state.answer.failure} /> : null}
      {state.kind === "report" ? <Document report={state.report} /> : null}
    </section>
  );
}

function Document({ report }: { readonly report: Report }): ReactElement {
  return (
    <>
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
                      <span key={n} className={styles.badge} aria-label={`引用 ${String(n)}`}>
                        [{String(n)}]
                      </span>
                    ))}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}
