import { createHmac } from "node:crypto";
import {
  nextRetryDelayMs,
  signWebhook,
  verifyWebhookSignature,
  WEBHOOK_MAX_ATTEMPTS,
  WEBHOOK_RETRY_DELAYS_MS,
} from "./webhook-signature";

const SECRET = "whsec_unit-test-secret";
const BODY = '{"id":"evt_1","type":"call.finished"}';

describe("webhook signature", () => {
  it("is t=<unix seconds>,v1=<hex HMAC-SHA256(secret, t + '.' + rawBody)>", () => {
    const header = signWebhook(SECRET, BODY, 1_800_000_000);
    const expected = createHmac("sha256", SECRET).update(`1800000000.${BODY}`).digest("hex");
    expect(header).toBe(`t=1800000000,v1=${expected}`);
  });

  it("verifies a good signature and rejects tampering, a wrong secret and malformed headers", () => {
    const now = 1_800_000_000;
    const header = signWebhook(SECRET, BODY, now);
    expect(verifyWebhookSignature(SECRET, BODY, header, now)).toBe(true);
    expect(verifyWebhookSignature(SECRET, BODY + " ", header, now)).toBe(false);
    expect(verifyWebhookSignature("whsec_other", BODY, header, now)).toBe(false);
    for (const bad of ["", "v1=abc", "t=1,v1=zz", `t=${now}`, `t=${now},v1=`]) {
      expect(verifyWebhookSignature(SECRET, BODY, bad, now)).toBe(false);
    }
  });

  it("rejects a timestamp more than five minutes off, in either direction", () => {
    const sentAt = 1_800_000_000;
    const header = signWebhook(SECRET, BODY, sentAt);
    expect(verifyWebhookSignature(SECRET, BODY, header, sentAt + 299)).toBe(true);
    expect(verifyWebhookSignature(SECRET, BODY, header, sentAt + 301)).toBe(false);
    expect(verifyWebhookSignature(SECRET, BODY, header, sentAt - 301)).toBe(false);
  });
});

describe("retry schedule", () => {
  it("retries five times with gaps of 1 min, 5 min, 15 min, 1 h and 6 h", () => {
    expect(WEBHOOK_RETRY_DELAYS_MS).toEqual([60_000, 300_000, 900_000, 3_600_000, 21_600_000]);
    expect(WEBHOOK_MAX_ATTEMPTS).toBe(6);
    expect([1, 2, 3, 4, 5].map(nextRetryDelayMs)).toEqual([60_000, 300_000, 900_000, 3_600_000, 21_600_000]);
    expect(nextRetryDelayMs(6)).toBeNull();
    expect(nextRetryDelayMs(0)).toBeNull();
  });
});
