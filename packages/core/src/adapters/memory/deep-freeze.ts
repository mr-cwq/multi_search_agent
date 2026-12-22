/**
 * Freezes a whole value, not just its top level, so a caller that reads state
 * out of the store cannot edit it through a nested object. Event data is plain
 * acyclic data, which is what keeps the recursion finite.
 */
export function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null) {
    return value;
  }

  Object.freeze(value);
  for (const nested of Object.values(value as Record<string, unknown>)) {
    deepFreeze(nested);
  }

  return value;
}
