import type { MouseEvent, ReactElement, ReactNode } from "react";

import { navigate } from "./use-route";

/**
 * An `<a>` that a person can also middle-click.
 *
 * The `href` is real, so "copy link address" and "open in a new tab" work and a
 * deep link is a deep link; the click handler only takes over the plain left click.
 * A modified click is left to the browser on purpose — `ctrl`+click that quietly
 * stayed in the same tab would be the one behaviour nobody forgives.
 */
export function AppLink({ href, children }: { href: string; children: ReactNode }): ReactElement {
  function onClick(event: MouseEvent<HTMLAnchorElement>): void {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }

    event.preventDefault();
    navigate(href);
  }

  return (
    <a href={href} onClick={onClick}>
      {children}
    </a>
  );
}
