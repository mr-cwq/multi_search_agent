/**
 * How many times a string occurs in another. Split-and-count rather than a
 * global regex: no lastIndex to reset, and no escaping of the needle.
 */
export function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}
