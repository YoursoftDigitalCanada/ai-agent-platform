/**
 * A name as one safe line, in the spirit of `safeSingleLine` (prompt-engine): line breaks, control characters, bidi and
 * zero-width characters (the "format" category) and line or paragraph separators become spaces; letters, combining marks
 * (so Indian scripts keep their vowel signs), digits, punctuation and symbols are kept; runs of spaces collapse.
 */
export function cleanName(value: string, maxLength: number): string {
  return value
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}\p{M}\p{P}\p{S} ]+/gu, " ")
    .replace(/ +/g, " ")
    .trim()
    .slice(0, maxLength)
    .trim();
}

/** True when the text has no NUL and something is left once it is flattened. */
export function isCleanableName(value: unknown, maxLength = 120): boolean {
  return typeof value === "string" && !value.includes("\u0000") && cleanName(value, maxLength).length > 0;
}
