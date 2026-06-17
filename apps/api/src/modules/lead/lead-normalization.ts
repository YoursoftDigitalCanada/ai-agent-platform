import { BadRequestException } from "@nestjs/common";
import { normalizeE164 } from "../voice/e164";

export function normalizeLeadPhone(value?: string | null): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return normalizeE164(trimmed);
}

export function normalizeLeadEmail(value?: string | null): string | null {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
    throw new BadRequestException("Email must be a valid email address.");
  }
  return normalized;
}

export function splitContactName(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return {
    firstName: parts[0] ?? null,
    lastName: parts.length > 1 ? parts.slice(1).join(" ") : null,
  };
}
