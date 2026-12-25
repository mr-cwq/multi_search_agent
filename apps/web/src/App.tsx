import type { ReactElement } from "react";

import { createClient } from "./api/client";
import type { Client } from "./api/client";
import { parseRoute } from "./router";
import { usePathname } from "./use-route";
import { RunDetail } from "./views/RunDetail";
import { RunsIndex } from "./views/RunsIndex";

import styles from "./App.module.css";

/**
 * The read surface.
 *
 * Two jobs and no third: decide which page the address asks for, and give that page a
 * client. Every question about what a response *means* belongs to the client; every
 * question about how a page *looks* belongs to the view. A component in between that
 * also decided what could be read would be the third opinion this stage keeps out.
 *
 * `client` is a prop with a default so the whole face can be rendered against a
 * transport that answers in a test, rather than against a patched global.
 */

const defaultClient: Client = createClient({
  fetch: (url, init) => globalThis.fetch(url, init),
});

export interface AppProps {
  readonly client?: Client;
}

export function App({ client = defaultClient }: AppProps): ReactElement {
  const pathname = usePathname();
  const route = parseRoute(pathname);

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

      {route.name === "runs" ? <RunsIndex client={client} /> : null}
      {route.name === "run" ? <RunDetail id={route.id} /> : null}
      {route.name === "unknown" ? (
        <section className={styles.unknown} role="alert">
          <p className={styles.unknownSentence}>没有这一页。</p>
          <p className={styles.unknownPath}>
            <code>{route.path}</code>
          </p>
        </section>
      ) : null}
    </main>
  );
}
