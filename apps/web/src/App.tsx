import type { ReactElement } from "react";

import styles from "./App.module.css";

/**
 * The read surface, at the stage where it is only a place to stand.
 *
 * Everything this page will say about runs, reports and metrics arrives in the
 * tickets after this one; what this ticket owes is that opening `/ui` is never a
 * blank tab and never a page that fetches something it did not have to.
 */
export function App(): ReactElement {
  return (
    <main className={styles.shell}>
      <header className={styles.header}>
        <p className={styles.product}>multi_search_agent</p>
        <h1 className={styles.title}>读面</h1>
        <p className={styles.lede}>
          这台机器上跑过什么，从这里看。
          <span className={styles.aside}>这一页只读——写仍然只在命令行。</span>
        </p>
      </header>
    </main>
  );
}
