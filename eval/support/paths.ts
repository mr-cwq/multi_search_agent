import { fileURLToPath } from "node:url";

/** The repository root, four levels up from `eval/support/`. */
export function repoRoot(): string {
  return fileURLToPath(new URL("../../", import.meta.url)).replace(/[\\/]$/u, "");
}

/** `eval/`, which is where the corpus, the set and the cassettes live. */
export function evalDir(): string {
  return `${repoRoot()}/eval`;
}

/** `eval/corpus/`: the pages every cassette was recorded from. */
export function corpusDir(): string {
  return `${evalDir()}/corpus`;
}
