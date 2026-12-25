import type { ReactElement } from "react";

import { AppLink } from "../app-link";
import { routeHref } from "../router";

import styles from "./RunDetail.module.css";

/**
 * Where one run will be read, at the stage where the address works and the page does
 * not yet say anything.
 *
 * It exists in this ticket because of one promise the index makes: a link can be
 * pasted to a colleague and opened cold. That promise is about the *address*, so the
 * address has to answer before the timeline does — and it answers honestly, with the
 * id it was given and nothing invented about a run it has not read.
 */
export function RunDetail({ id }: { readonly id: string }): ReactElement {
  return (
    <section className={styles.section}>
      <h2 className={styles.heading}>一条 run</h2>
      <p className={styles.lede}>
        这一页的详情还在路上（S5-05）。地址已经能用，所以可以先把它发给别人。
      </p>
      <p className={styles.id}>
        run id：<code>{id}</code>
      </p>
      <p className={styles.back}>
        <AppLink href={routeHref({ name: "runs" })}>回到列表</AppLink>
      </p>
    </section>
  );
}
