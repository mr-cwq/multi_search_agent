import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App";
import "./styles.css";

/**
 * The only place that touches the document. Everything below this line is a
 * component, which is what lets the tests render the app without a page.
 */
const host = document.getElementById("root");

if (host === null) {
  // A build whose index.html lost its mount point is a build that cannot run, and
  // silently rendering nowhere would look exactly like a page that works.
  throw new Error("index.html has no #root to mount on");
}

createRoot(host).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
