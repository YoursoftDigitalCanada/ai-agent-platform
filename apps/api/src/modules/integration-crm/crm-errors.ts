import { HttpException } from "@nestjs/common";

export type CrmErrorCode =
  | "DO_NOT_CALL"
  | "OUTSIDE_CALLING_HOURS"
  | "BUSY"
  | "USAGE_LIMIT"
  | "AGENT_NOT_FOUND"
  | "NO_PHONE_NUMBER"
  | "CALL_NOT_FOUND"
  | "CALL_FINISHED"
  | "RECORDING_NOT_AVAILABLE"
  | "IDEMPOTENCY_MISMATCH"
  | "CALL_UNCONFIRMED_PENDING";

const STATUS: Record<CrmErrorCode, number> = {
  DO_NOT_CALL: 409,
  OUTSIDE_CALLING_HOURS: 422,
  BUSY: 429,
  USAGE_LIMIT: 402,
  AGENT_NOT_FOUND: 404,
  NO_PHONE_NUMBER: 422,
  CALL_NOT_FOUND: 404,
  CALL_FINISHED: 409,
  RECORDING_NOT_AVAILABLE: 404,
  IDEMPOTENCY_MISMATCH: 409,
  CALL_UNCONFIRMED_PENDING: 409,
};

/** An HTTP error with a stable machine-readable `code` the CRM switches on. */
export class CrmError extends HttpException {
  constructor(
    readonly code: CrmErrorCode,
    message: string,
    extra: Record<string, unknown> = {},
  ) {
    super({ code, message, ...extra }, STATUS[code]);
  }
}
