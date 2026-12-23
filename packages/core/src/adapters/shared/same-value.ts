/**
 * Structural equality on plain data. Two stores use it for the same question —
 * "is this the draft I already appended, or a different body reusing the same
 * idempotency key?" — so it lives here rather than in either adapter: if the
 * two disagreed, the memory and SQLite stores would disagree about what a
 * replay is.
 *
 * A key that is absent and a key set to `undefined` are the same body. They have
 * to be: the memory store keeps the caller's object, SQLite round-trips it
 * through JSON, and JSON has no way to spell `undefined`. Without this rule the
 * same draft would be a replay in one adapter and a conflict in the other.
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

  const leftEntries = entriesOf(left);
  const rightEntries = entriesOf(right);
  if (leftEntries.length !== rightEntries.length) {
    return false;
  }

  return leftEntries.every(([key, value]) => sameValue(value, (right as Record<string, unknown>)[key]));
}

function entriesOf(value: object): [string, unknown][] {
  return Object.entries(value).filter(([, entry]) => entry !== undefined);
}
