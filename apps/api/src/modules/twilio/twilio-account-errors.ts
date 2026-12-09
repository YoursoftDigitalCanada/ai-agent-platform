import { BadRequestException, HttpException, ServiceUnavailableException } from "@nestjs/common";

/** Why a Twilio request failed, from the point of view of the platform. */
export type TwilioFailureKind = "ACCOUNT" | "UNAVAILABLE" | "DESTINATION" | "REQUEST";

/** Twilio error codes that mean "something is wrong with the owner's account or caller number" and stop all calling. */
const ACCOUNT_CODES = new Set([
  20003, // authentication failed
  20005, // account not active
  20008, // test credentials cannot do this
  21210, // 'From' number not verified
  21212, // invalid 'From' number
  21606, // 'From' number not owned by the account
]);

/** Codes about one destination (trial-verified 'To', geographic permission, blocked 'To'): that call fails, calling goes on. */
const DESTINATION_CODES = new Set([
  21215, // geographic permission for this destination
  21216, // call to this number not allowed
  21219, // 'To' number not verified (trial account)
  21408, // permission not enabled for the region of the 'To' number
  21608, // trial account: unverified destination
]);

const ACCOUNT_MESSAGE = /insufficient\s+funds|low\s+balance|account\s+(is\s+)?(suspended|closed|not\s+active|inactive|disabled)|authenticat/i;

export function classifyTwilioFailure(httpStatus: number, code: number | null, message: string | null): TwilioFailureKind {
  if (httpStatus === 429 || httpStatus >= 500) return "UNAVAILABLE";
  if (code !== null && DESTINATION_CODES.has(code)) return "DESTINATION";
  if (code !== null && ACCOUNT_CODES.has(code)) return "ACCOUNT";
  if (httpStatus === 401 || httpStatus === 402) return "ACCOUNT";
  // A 403 with no account-level code is only an account problem when the text says so; otherwise it fails that one call.
  if (message && ACCOUNT_MESSAGE.test(message)) return "ACCOUNT";
  return "REQUEST";
}

/** A sentence for one call that Twilio refused because of its destination. */
export function destinationProblemMessage(code: number | null): string {
  if (code === 21215 || code === 21216 || code === 21408) {
    return "Twilio does not allow calling this destination from this account (check the account's geographic permissions).";
  }
  if (code === 21219 || code === 21608) {
    return "This Twilio account can only call verified numbers (trial restriction); this number is not verified.";
  }
  return "Twilio refused to call this number.";
}

/** `AC0123...cdef` -> `AC...cdef`: the type prefix and the last four characters. */
export function maskSid(sid: string | null | undefined): string | null {
  if (!sid) return null;
  return `${sid.slice(0, 2)}...${sid.slice(-4)}`;
}

/** One line, no token-like or SID-like strings, bounded. Safe to store, log and return. */
export function cleanTwilioText(text: string | null | undefined, max = 300): string {
  return (text ?? "")
    .replace(/\b(AC|SK|PN|CA|MM|SM|RE|AP|QU|TK)[0-9a-fA-F]{32}\b/g, (sid) => maskSid(sid) ?? "")
    .replace(/\b[0-9a-fA-F]{32}\b/g, "[redacted]")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/** A sentence for the business owner. Never the raw provider text for known problems. */
export function accountProblemMessage(httpStatus: number, code: number | null, raw: string | null): string {
  if (code === 20003 || httpStatus === 401) {
    return "Twilio rejected the account credentials (authentication failed). Reconnect Twilio with the current Account SID and Auth Token.";
  }
  if (code === 20005 || /suspended|closed|not\s+active|inactive|disabled/i.test(raw ?? "")) {
    return "The Twilio account is not active (it may be suspended or closed).";
  }
  if (httpStatus === 402 || /insufficient\s+funds|balance/i.test(raw ?? "")) {
    return "The Twilio account has insufficient funds. Add balance to the Twilio account and reconnect.";
  }
  if (code === 21210 || code === 21212 || code === 21606) {
    return "The caller number is not available on this Twilio account (it may have been released or is not verified).";
  }
  const detail = cleanTwilioText(raw, 160);
  return `Twilio refused the request${code ? ` (code ${code})` : ""}${detail ? `: ${detail}` : "."}`;
}

/**
 * The owner's own Twilio account refused a request for an account-level reason (credentials, suspension, funds,
 * a released number). Never a platform outage: the call endpoint answers 422 TWILIO_ACCOUNT_PROBLEM and nothing retries.
 */
export class TwilioAccountProblemError extends HttpException {
  readonly code = "TWILIO_ACCOUNT_PROBLEM" as const;

  constructor(
    message: string,
    readonly twilioCode: number | null = null,
  ) {
    super({ code: "TWILIO_ACCOUNT_PROBLEM", message }, 422);
  }
}

/**
 * Twilio may or may not have acted: the request timed out, the connection broke after it was sent, or a success answer
 * could not be read. A call start that ends like this is UNCONFIRMED, never simply failed.
 */
export class TwilioUnconfirmedError extends ServiceUnavailableException {
  readonly unconfirmed = true as const;
}

export function isUnconfirmedError(error: unknown): boolean {
  return error instanceof TwilioUnconfirmedError;
}

/** Twilio codes for a number that is not a valid destination at all (as opposed to one the account may not call). */
const INVALID_DESTINATION_CODES = new Set([
  21211, // invalid 'To' phone number
  21214, // 'To' phone number cannot be reached
  21217, // phone number does not appear to be valid
  21401, // invalid phone number
]);

export type CallRejectionCode = "DESTINATION_NOT_ALLOWED" | "INVALID_DESTINATION" | "CALL_REJECTED";

/** A call start Twilio refused for a reason about this one call: HTTP 400 with a stable `code` the CRM switches on. */
export class TwilioCallRejectedError extends BadRequestException {
  constructor(
    readonly rejection: CallRejectionCode,
    message: string,
    readonly twilioCode: number | null = null,
  ) {
    super({ code: rejection, message });
  }
}

/** The code for a Twilio 4xx that is not an account problem. */
export function callRejectionCode(kind: TwilioFailureKind, code: number | null): CallRejectionCode {
  if (kind === "DESTINATION") return "DESTINATION_NOT_ALLOWED";
  if (code !== null && INVALID_DESTINATION_CODES.has(code)) return "INVALID_DESTINATION";
  return "CALL_REJECTED";
}
