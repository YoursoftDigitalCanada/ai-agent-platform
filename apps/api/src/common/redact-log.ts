/**
 * Makes error text safe for a log line: no URLs (they may carry credentials or tokens), no Twilio SIDs, no tokens or
 * long secrets, no key=value secrets, no e-mail addresses or phone numbers.
 */
export function redactLogText(text: string, max = 300): string {
  return text
    .split("\n")[0]
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[url]")
    .replace(/\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]")
    .replace(/\b(token|secret|password|passwd|authorization|api[_-]?key|auth[_-]?token|signature)(["']?\s*[:=]\s*)\S+/gi, "$1$2[redacted]")
    .replace(/\b[A-Z]{2}[0-9a-fA-F]{32}\b/g, "[sid]")
    .replace(/\b(?:sk|pk|rk|whsec)[-_][A-Za-z0-9_-]{8,}\b/g, "[key]")
    .replace(/\b[A-Za-z0-9+/_=-]{24,}\b/g, "[redacted]")
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[email]")
    .replace(/\+\d[\d\s().-]{7,}\d/g, "[phone]")
    .slice(0, max);
}
