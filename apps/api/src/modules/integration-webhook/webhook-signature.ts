import { createHmac, timingSafeEqual } from "node:crypto";

/** `X-Agent-Signature: t=<unix seconds>,v1=<hex>` where v1 = HMAC-SHA256(secret, t + "." + rawBody). */
export function signWebhook(secret: string, rawBody: string, timestampSeconds: number) {
  const v1 = createHmac("sha256", secret).update(`${timestampSeconds}.${rawBody}`).digest("hex");
  return `t=${timestampSeconds},v1=${v1}`;
}

/** The check the CRM performs. Kept here so the contract is tested from the platform side. */
export function verifyWebhookSignature(
  secret: string,
  rawBody: string,
  header: string,
  nowSeconds: number,
  toleranceSeconds = 300,
) {
  const match = /^t=(\d+),v1=([0-9a-f]+)$/.exec(header.trim());
  if (!match) return false;
  const timestamp = Number(match[1]);
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) return false;
  const expected = Buffer.from(signWebhook(secret, rawBody, timestamp).split("v1=")[1], "hex");
  const received = Buffer.from(match[2], "hex");
  return expected.length === received.length && timingSafeEqual(expected, received);
}

/** Gaps before each retry: 1 min, 5 min, 15 min, 1 h, 6 h. A first attempt plus five retries. */
export const WEBHOOK_RETRY_DELAYS_MS = [60_000, 300_000, 900_000, 3_600_000, 21_600_000] as const;
export const WEBHOOK_MAX_ATTEMPTS = WEBHOOK_RETRY_DELAYS_MS.length + 1;

/** Delay before the next attempt, or null when the attempts are used up. `attemptsMade` includes the one that just failed. */
export function nextRetryDelayMs(attemptsMade: number): number | null {
  return attemptsMade >= 1 && attemptsMade <= WEBHOOK_RETRY_DELAYS_MS.length
    ? WEBHOOK_RETRY_DELAYS_MS[attemptsMade - 1]
    : null;
}
