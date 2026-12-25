import { useSyncExternalStore } from "react";

/**
 * The address bar as React state, with no store behind it.
 *
 * `useSyncExternalStore` rather than `useState` + an effect: the pathname lives
 * outside React, so a snapshot read during render is the honest way to subscribe to
 * it, and it keeps two components reading the same address from disagreeing for a
 * frame.
 *
 * `pushState` does not fire `popstate`, which is why `navigate` announces itself with
 * its own event: a listener that only watched `popstate` would render the new page
 * on a back button and not on a link.
 */

const NAVIGATED = "msa:navigate";

function subscribe(onChange: () => void): () => void {
  window.addEventListener("popstate", onChange);
  window.addEventListener(NAVIGATED, onChange);

  return () => {
    window.removeEventListener("popstate", onChange);
    window.removeEventListener(NAVIGATED, onChange);
  };
}

function snapshot(): string {
  return window.location.pathname;
}

export function usePathname(): string {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** Push an address and tell the subscribers. A no-op for the address already shown. */
export function navigate(to: string): void {
  if (to === snapshot()) {
    return;
  }

  window.history.pushState(null, "", to);
  window.dispatchEvent(new Event(NAVIGATED));
}
