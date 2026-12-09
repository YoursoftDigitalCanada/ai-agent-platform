import { HttpException } from "@nestjs/common";

export type ProvisioningErrorCode =
  | "UNAUTHORIZED"
  | "RATE_LIMITED"
  | "TENANT_NOT_FOUND"
  | "ORGANIZATION_DELETED"
  | "AGENT_MISSING"
  | "PLAN_LIMIT"
  | "NO_PHONE_NUMBERS_CONFIGURED"
  | "NO_PHONE_NUMBER_AVAILABLE"
  | "PHONE_NUMBER_NOT_ALLOWED"
  | "PHONE_NUMBER_UNAVAILABLE"
  | "PHONE_NUMBER_NOT_ON_ACCOUNT"
  | "PHONE_NUMBER_NOT_VOICE_CAPABLE"
  | "PHONE_NUMBER_ALREADY_ASSIGNED"
  | "TELEPHONY_UNAVAILABLE";

const STATUS: Record<ProvisioningErrorCode, number> = {
  UNAUTHORIZED: 401,
  RATE_LIMITED: 429,
  TENANT_NOT_FOUND: 404,
  ORGANIZATION_DELETED: 409,
  AGENT_MISSING: 409,
  PLAN_LIMIT: 402,
  NO_PHONE_NUMBERS_CONFIGURED: 409,
  NO_PHONE_NUMBER_AVAILABLE: 409,
  PHONE_NUMBER_NOT_ALLOWED: 403,
  PHONE_NUMBER_UNAVAILABLE: 409,
  PHONE_NUMBER_NOT_ON_ACCOUNT: 422,
  PHONE_NUMBER_NOT_VOICE_CAPABLE: 422,
  PHONE_NUMBER_ALREADY_ASSIGNED: 409,
  TELEPHONY_UNAVAILABLE: 503,
};

/** An HTTP error with a stable machine-readable `code` the CRM switches on. */
export class ProvisioningError extends HttpException {
  constructor(
    readonly code: ProvisioningErrorCode,
    message: string,
  ) {
    super({ code, message }, STATUS[code]);
  }
}
