import type { RunSnapshot } from "@msa/core/browser";
import { useEffect, useState } from "react";
import type { ReactElement } from "react";

import { fetchRuns } from "../api/runs";
import { AppLink } from "../app-link";
import type { Client } from "../api/client";
import type { Failure } from "../api/failure";
import { formatInstant } from "../format";
import { routeHref } from "../router";
import { RUN_STATUS_TEXT, RUN_STATUS_TONE } from "../status-text";
import { FailureNotice } from "./FailureNotice";

import styles from "./RunsIndex.module.css";

/**
 * What this machine has run, newest first.
 *
 * Four columns and no more: status, question, creation time, step count. Cost and
 * duration are *not* here, and their absence is a decision rather than an omission —
 * neither is a column of the run, both are folds over the log, and folding twenty
 * runs to fill two cells would be a read amplification this page does not get to
 * charge for. Where they are visible is the detail page, one run at a time.
 *
 * The three failure kinds arrive from the client already classified; this view draws
 * them and does not decide what went wrong.
 */

/**
 * The command that makes the first run, exactly as the runbook writes it.
 *
 * Two lines, because the database is the one thing nothing else creates: a person
 * who runs only the second line meets a CLI that fails at its first statement.
 */
export const FIRST_RUN_COMMAND = `pnpm msa db migrate
pnpm msa run start --question "how does sqlite fts5 rank a match"`;

const KEYS_NOTE =
  "第二条需要 MSA_API_KEY 与 MSA_LLM_API_KEY；PowerShell 里写 $env:MSA_API_KEY=…，sh 里写 export MSA_API_KEY=…。";

type State =
  | { readonly kind: "loading" }
  | { readonly kind: "failed"; readonly failure: Failure }
  | { readonly kind: "runs"; readonly runs: readonly RunSnapshot[] };

export function RunsIndex({ client }: { readonly client: Client }): ReactElement {
  const [state, setState] = useState<State>({ kind: "loading" });

  useEffect(() => {
    const controller = new AbortController();
    let live = true;

    void fetchRuns(client, undefined, controller.signal).then((loaded) => {
      if (!live) {
        return;
      }

      setState(
        loaded.ok
          ? { kind: "runs", runs: loaded.value }
          : { kind: "failed", failure: loaded.failure },
      );
    });

    return () => {
      live = false;
      controller.abort();
    };
  }, [client]);

  return (
    <section className={styles.section}>
      <h2 className={styles.heading}>跑过什么</h2>
      {state.kind === "loading" ? (
        <p aria-busy="true" className={styles.loading}>
          正在读…
        </p>
      ) : null}
      {state.kind === "failed" ? <FailureNotice failure={state.failure} /> : null}
      {state.kind === "runs" && state.runs.length === 0 ? <EmptyRuns /> : null}
      {state.kind === "runs" && state.runs.length > 0 ? <RunsTable runs={state.runs} /> : null}
    </section>
  );
}

function RunsTable({ runs }: { readonly runs: readonly RunSnapshot[] }): ReactElement {
  return (
    <table className={styles.table}>
      <caption className={styles.caption}>{`最近的 ${String(runs.length)} 条`}</caption>
      <thead>
        <tr>
          <th scope="col">状态</th>
          <th scope="col">问题</th>
          <th scope="col">创建时间 (UTC)</th>
          <th scope="col" className={styles.number}>
            步数
          </th>
        </tr>
      </thead>
      <tbody>
        {runs.map(({ run, steps }) => {
          const instant = formatInstant(run.createdAt);

          return (
            <tr key={run.id}>
              <td>
                <span
                  className={styles.chip}
                  data-tone={RUN_STATUS_TONE[run.status]}
                  data-status={run.status}
                  title={run.status}
                >
                  {RUN_STATUS_TEXT[run.status]}
                </span>
              </td>
              <td className={styles.question}>
                <AppLink href={routeHref({ name: "run", id: run.id })}>{run.question}</AppLink>
              </td>
              <td className={styles.time}>
                <time dateTime={instant.iso}>{instant.text}</time>
              </td>
              <td className={styles.number}>{steps.length}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/**
 * An empty library is a place to start, not a blank page.
 *
 * The command is a `<pre>` a person can select in one gesture, and it is the runbook's
 * two lines character for character — a friendly-looking command that does not run is
 * worse than no command, because it costs the reader a debugging session to learn the
 * page was guessing.
 */
function EmptyRuns(): ReactElement {
  return (
    <section className={styles.empty}>
      <h3 className={styles.emptyHeading}>这台机器上还没有一条 run</h3>
      <p className={styles.emptyLede}>库是空的。造第一条：</p>
      <pre className={styles.command}>
        <code>{FIRST_RUN_COMMAND}</code>
      </pre>
      <p className={styles.emptyNote}>{KEYS_NOTE}</p>
    </section>
  );
}
