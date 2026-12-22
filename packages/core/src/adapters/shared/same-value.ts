/**
 * Structural equality on plain data. Two stores use it for the same question —
 * "is this the draft I already appended, or a different body reusing the same
 * idempotency key?" — so it lives here rather than in either adapter: if the
 * two disagreed, the memory and SQLite stores would disagree about what a
 * replay is.
 */
export function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) {
    return true;
  }

  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }

    return left.every((item, index) => sameValue(item, right[index]));
  }

  if (typeof left !== "object" || left === null || typeof right !== "object" || right === null) {
    return false;
  }

  const leftEntries = Object.entries(left as Record<string, unknown>);
  const rightEntries = Object.entries(right as Record<string, unknown>);
  if (leftEntries.length !== rightEntries.length) {
    return false;
  }

  return leftEntries.every(([key, value]) => sameValue(value, (right as Record<string, unknown>)[key]));
}
