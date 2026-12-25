import type { ReactElement } from "react";

import { createClient } from "./api/client";
import type { Client } from "./api/client";
import { AppLink } from "./app-link";
import { browserSource } from "./live/follow";
import type { LiveSource } from "./live/follow";
import { parseRoute, routeHref } from "./router";
import { usePathname } from "./use-route";
import { RunDetail } from "./views/RunDetail";
import { ReportView } from "./views/ReportView";
import { RunsIndex } from "./views/RunsIndex";
import { Signals } from "./views/Signals";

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
  /**
   * How the run page opens its stream, passed down rather than reached for.
   *
   * The composition root is where a test replaces the socket: a view that called
   * `new EventSource` itself could only be tested in a browser with a server behind it,
   * and the three states of the banner would then be three slow integration tests instead
   * of three assertions.
   */
  readonly open?: (url: string) => LiveSource;
}

export function App({ client = defaultClient, open = browserSource }: AppProps): ReactElement {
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
        {/* Two pages, so two links rather than a menu: the address is the state, and
         * these are the only two addresses a person needs to remember. */}
        <nav className={styles.nav}>
          <AppLink href={routeHref({ name: "runs" })}>跑过什么</AppLink>
          <AppLink href={routeHref({ name: "signals" })}>指标</AppLink>
        </nav>
      </header>

      {route.name === "runs" ? <RunsIndex client={client} /> : null}
      {route.name === "run" ? <RunDetail id={route.id} client={client} open={open} /> : null}
      {route.name === "report" ? <ReportView id={route.id} client={client} /> : null}
      {route.name === "signals" ? <Signals client={client} /> : null}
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
