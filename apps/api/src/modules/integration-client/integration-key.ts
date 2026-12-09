import { createHash, randomBytes } from "node:crypto";

export const INTEGRATION_KEY_PREFIX = "zak_live_";
const KEY_PREFIX_DISPLAY_LENGTH = 16;

export function generateIntegrationKey() {
  const key = `${INTEGRATION_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
  return { key, keyPrefix: keyPrefixOf(key), keyHash: hashIntegrationKey(key) };
}

export function keyPrefixOf(key: string) {
  return key.slice(0, KEY_PREFIX_DISPLAY_LENGTH);
}

export function hashIntegrationKey(key: string) {
  return createHash("sha256").update(key).digest("hex");
}

export function generateWebhookSecret() {
  return `whsec_${randomBytes(32).toString("base64url")}`;
}
