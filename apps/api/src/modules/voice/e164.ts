import { BadRequestException } from "@nestjs/common";

export function normalizeE164(value: string): string {
  const trimmed = value.trim();
  const normalized = trimmed.startsWith("+")
    ? `+${trimmed.slice(1).replace(/\D/g, "")}`
    : normalizeNorthAmericanNumber(trimmed);

  if (!/^\+[1-9]\d{7,14}$/.test(normalized)) {
    throw new BadRequestException("Phone number must be in E.164 format.");
  }
  return normalized;
}

function normalizeNorthAmericanNumber(value: string): string {
  const digits = value.replace(/\D/g, "");
  if (digits.length === 10) {
    return `+1${digits}`;
  }
  if (digits.length === 11 && digits.startsWith("1")) {
    return `+${digits}`;
  }
  return value.trim().replace(/[\s().-]/g, "");
}
