import type { ReactElement } from "react";

import { describeFailure } from "../api/failure";
import type { Failure } from "../api/failure";

import styles from "./FailureNotice.module.css";

/**
 * One failure, in the words the client chose for its kind.
 *
 * Every view on this face renders a failure this way, which is what keeps "a bad
 * response never blanks the page" from being a promise each view has to remember
 * separately. `data-kind` is on the element so a test can assert *which* of the
 * three happened rather than only that something is red.
 *
 * What is deliberately not here: the run's cost, its duration, or a guess at what
 * went wrong. A reader who wants the detail gets the field paths or the server's own
 * message, and nothing is invented between them.
 */
export function FailureNotice({ failure }: { readonly failure: Failure }): ReactElement {
  return (
    <section className={styles.notice} data-kind={failure.kind} role="alert">
      <p className={styles.sentence}>{describeFailure(failure)}</p>
      {failure.kind === "contract" ? (
        <ul className={styles.detail}>
          {failure.issues.map((issue) => (
            <li key={issue}>
              <code>{issue}</code>
            </li>
          ))}
        </ul>
      ) : null}
      {failure.kind === "refused" && failure.message !== "" ? (
        <p className={styles.detail}>{failure.message}</p>
      ) : null}
    </section>
  );
}
