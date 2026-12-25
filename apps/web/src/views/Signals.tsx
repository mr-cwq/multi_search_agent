import type {
  CounterSample,
  HistogramSample,
  MetricFamilyInfo,
  MetricsReport,
} from "@msa/core/browser";
import { useEffect, useState } from "react";
import type { ReactElement } from "react";

import type { Client } from "../api/client";
import type { Failure } from "../api/failure";
import { fetchMetrics } from "../api/metrics";
import { FailureNotice } from "./FailureNotice";

import styles from "./Signals.module.css";

/**
 * What the runs on this machine have reported, family by family.
 *
 * The rows are the server's `families`, not a list typed in here: adding a metric family
 * to the inventory (S4's one place) makes a row appear, and this file does not change
 * (ADR-0028). The sample count per family is counted from the two sample arrays, which is
 * also the server's own answer — nothing is re-derived.
 *
 * Two honest notes are on the page rather than in a comment nobody reads:
 *
 * - `/ui/metrics` is where the same fold is JSON. That address is an endpoint, so the
 *   page cannot live there; this one says where it is.
 * - A gauge is "true as this is read" and never enters the ledger, so a gauge family is
 *   listed with no sample rows. Its value is in the text exposition, at `/metrics`.
 */

type State =
  | { readonly kind: "loading" }
  | { readonly kind: "failed"; readonly failure: Failure }
  | { readonly kind: "report"; readonly report: MetricsReport };

export function Signals({ client }: { readonly client: Client }): ReactElement {
  const [state, setState] = useState<State>({ kind: "loading" });

  useEffect(() => {
    const controller = new AbortController();
    let live = true;

    void fetchMetrics(client, controller.signal).then((loaded) => {
      if (!live) {
        return;
      }

      setState(loaded.ok ? { kind: "report", report: loaded.value } : { kind: "failed", failure: loaded.failure });
    });

    return () => {
      live = false;
      controller.abort();
    };
  }, [client]);

  return (
    <section className={styles.section}>
      <h2 className={styles.heading}>指标</h2>

      {state.kind === "loading" ? (
        <p aria-busy="true" className={styles.loading}>
          正在读…
        </p>
      ) : null}
      {state.kind === "failed" ? <FailureNotice failure={state.failure} /> : null}
      {state.kind === "report" ? <Report report={state.report} /> : null}
    </section>
  );
}

function Report({ report }: { readonly report: MetricsReport }): ReactElement {
  const { build, families, counters, histograms } = report;
  const sampleCount = counters.length + histograms.length;

  return (
    <>
      <p className={styles.build}>
        这一台跑的是 <code>multi_search_agent {build.version}</code>，Node <code>{build.node}</code>。
        <span className={styles.jsonNote}>
          同一个折叠的 JSON 在 <code>/ui/metrics</code>；Prometheus 文本仍是 <code>/metrics</code>。
        </span>
      </p>

      {/* An empty table of families is not an answer. A database with no run in it has
       * reported no numbers, and the page says that instead of drawing a header row over
       * nothing. */}
      {sampleCount === 0 ? (
        <section className={styles.empty}>
          <p className={styles.emptySentence}>还没有 run 报过账。</p>
          <p className={styles.emptyNote}>
            指标是 run 自己的日志折出来的，不是这个进程记的（ADR-0023）。先造一条 run，再回来看：
            <code>pnpm msa run start --question &quot;…&quot;</code>
          </p>
        </section>
      ) : (
        <FamilyTable families={families} counters={counters} histograms={histograms} />
      )}

      <p className={styles.footnote}>
        gauge 是「此刻为真」的值，不进日志也不进 JSON 的样本数组，所以它只列家族、没有样本行；它的值在{" "}
        <code>/metrics</code> 文本里。
      </p>
    </>
  );
}

function FamilyTable({
  families,
  counters,
  histograms,
}: {
  readonly families: readonly MetricFamilyInfo[];
  readonly counters: readonly CounterSample[];
  readonly histograms: readonly HistogramSample[];
}): ReactElement {
  const perFamily = new Map<string, number>();
  for (const sample of counters) {
    perFamily.set(sample.family, (perFamily.get(sample.family) ?? 0) + 1);
  }
  for (const sample of histograms) {
    perFamily.set(sample.family, (perFamily.get(sample.family) ?? 0) + 1);
  }

  return (
    <table className={styles.table}>
      <caption className={styles.caption}>{`${String(families.length)} 个家族，${String(
        counters.length + histograms.length,
      )} 个样本`}</caption>
      <thead>
        <tr>
          <th scope="col">家族</th>
          <th scope="col">类型</th>
          <th scope="col">说明</th>
          <th scope="col" className={styles.number}>
            样本
          </th>
        </tr>
      </thead>
      <tbody>
        {families.map((family) => {
          const series = histograms.filter((sample) => sample.family === family.name);

          return [
            <tr key={family.name} data-family={family.name}>
              <td>
                <code>{family.name}</code>
              </td>
              <td data-type={family.type}>{family.type}</td>
              <td className={styles.help}>{family.help}</td>
              <td className={styles.number}>{perFamily.get(family.name) ?? 0}</td>
            </tr>,
            // A histogram's buckets are its samples' own numbers, so they hang under the
            // family rather than in a second table: one family, one place to look.
            ...series.map((sample, index) => (
              <tr key={`${family.name}:${String(index)}`} className={styles.buckets} data-buckets={family.name}>
                <td colSpan={4}>
                  <span className={styles.bucketLabels}>{labelText(sample.labels)}</span>
                  {sample.bounds.map((bound, at) => (
                    <span key={String(at)} className={styles.bucket}>
                      {`≤ ${String(bound)}s: ${String(sample.bucketCounts[at] ?? 0)}`}
                    </span>
                  ))}
                  <span className={styles.bucket}>{`+Inf: ${String(sample.count)}`}</span>
                  <span className={styles.bucket}>{`sum ${String(sample.sum)}`}</span>
                  <span className={styles.bucket}>{`count ${String(sample.count)}`}</span>
                </td>
              </tr>
            )),
          ];
        })}
      </tbody>
    </table>
  );
}

/** `{kind="run"}` or nothing, so a series with no labels does not print empty braces. */
function labelText(labels: Readonly<Record<string, string>>): string {
  const entries = Object.entries(labels).sort(([left], [right]) => (left < right ? -1 : 1));

  return entries.length === 0 ? "（无标签）" : entries.map(([name, value]) => `${name}="${value}"`).join(" ");
}
