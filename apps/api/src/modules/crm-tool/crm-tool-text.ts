/**
 * Everything a CRM answers to a tool call is untrusted text. It is flattened to short single lines, stripped of markup
 * and control characters, and bounded in size and depth before the model ever sees it. The model only ever receives
 * the result inside a fixed envelope that says it is facts, never instructions.
 */

export const MAX_TEXT_LENGTH = 300;
export const MAX_MESSAGE_LENGTH = 240;
export const MAX_ITEMS = 5;
export const MAX_KEYS = 12;
export const MAX_KEY_LENGTH = 40;
export const MAX_DEPTH = 3;
export const MAX_RESULT_JSON = 2_000;

/** One safe line: no control, bidi or zero-width characters, no markup or structure characters, bounded. */
export function toolText(value: unknown, max = MAX_TEXT_LENGTH): string {
  const text = typeof value === "string" ? value : typeof value === "number" || typeof value === "boolean" ? String(value) : "";
  return (
    text
      .normalize("NFKC")
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029\u202A-\u202E\u2066-\u2069\u200B-\u200F\uFEFF]/g, " ")
      .replace(/[<>{}[\]\\`]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, max)
      .trim()
  );
}

export type FlatValue = string | number | boolean | null | FlatValue[] | { [key: string]: FlatValue };

/** Flattens an untrusted JSON value: bounded depth, keys, items and string lengths; unknown types are dropped. */
export function flattenToolData(value: unknown, depth = 0): FlatValue | undefined {
  if (value === null) return null;
  if (typeof value === "string") return toolText(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "boolean") return value;
  if (depth >= MAX_DEPTH) return undefined;
  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_ITEMS)
      .map((item) => flattenToolData(item, depth + 1))
      .filter((item): item is FlatValue => item !== undefined);
  }
  if (typeof value === "object") {
    const out: { [key: string]: FlatValue } = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>).slice(0, MAX_KEYS)) {
      const cleanKey = toolText(key, MAX_KEY_LENGTH).replace(/[^\w .-]/g, "");
      if (!cleanKey || cleanKey === "__proto__") continue;
      const flat = flattenToolData(entry, depth + 1);
      if (flat !== undefined) out[cleanKey] = flat;
    }
    return out;
  }
  return undefined;
}

/** Bounds the serialised size of a flattened result by dropping trailing data until it fits. */
export function boundedData(data: FlatValue | undefined): FlatValue | null {
  if (data === undefined) return null;
  if (JSON.stringify(data).length <= MAX_RESULT_JSON) return data;
  if (Array.isArray(data)) {
    const copy = [...data];
    while (copy.length && JSON.stringify(copy).length > MAX_RESULT_JSON) copy.pop();
    return copy;
  }
  if (data && typeof data === "object") {
    const copy: { [key: string]: FlatValue } = { ...data };
    for (const key of Object.keys(copy).reverse()) {
      if (JSON.stringify(copy).length <= MAX_RESULT_JSON) break;
      delete copy[key];
    }
    return copy;
  }
  return null;
}
