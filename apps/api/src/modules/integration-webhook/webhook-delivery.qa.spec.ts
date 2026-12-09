/* eslint-disable @typescript-eslint/no-explicit-any */
import { Logger } from "@nestjs/common";
import { PortEncryptionService } from "../port-request/port-encryption.service";
import { WEBHOOK_MAX_ATTEMPTS, WEBHOOK_RETRY_DELAYS_MS, verifyWebhookSignature } from "./webhook-signature";
import { WebhookDeliveryService } from "./webhook-delivery.service";

const lookupMock = jest.fn(async (host: string) => (host ? [{ address: "127.0.0.1", family: 4 }] : []));
jest.mock("node:dns", () => {
  const actual = jest.requireActual("node:dns");
  const lookup = (host: string, options: any, callback: any) => {
    const cb = typeof options === "function" ? options : callback;
    void lookupMock(host).then((rows: any[]) => (options?.all ? cb(null, rows) : cb(null, rows[0].address, rows[0].family)));
  };
  return { ...actual, lookup, promises: { ...actual.promises, lookup: (host: string) => lookupMock(host).then((rows: any[]) => (rows.length === 1 ? rows[0] : rows)) } };
});

const SECRET = "whsec_qa-secret-value-123";
const PAYLOAD = { id: "evt_qa", type: "call.summarized", callId: "call-1", summary: "SENSITIVE-SUMMARY-TEXT", transcript: [{ speaker: "lead", text: "SENSITIVE-TRANSCRIPT-TEXT", at: 1 }] };

describe("QA WebhookDeliveryService", () => {
  const encryption = new PortEncryptionService({ get: () => "qa-unit-test-encryption-key" } as never);
  let delivery: Record<string, any>;
  let client: Record<string, any> | null;
  const prisma = {
    webhookDelivery: {
      findUnique: jest.fn(async () => delivery),
      update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        delivery = { ...delivery, ...data };
        return delivery;
      }),
      findMany: jest.fn(async () => []),
    },
    integrationClient: { findFirst: jest.fn(async () => client) },
  };
  const queue = { setProcessor: jest.fn(), enqueue: jest.fn(async () => undefined) };
  const service = new WebhookDeliveryService(prisma as never, queue as never, encryption);
  const fetchMock = jest.fn();
  const originalFetch = globalThis.fetch;
  const originalEnv = process.env.NODE_ENV;

  beforeEach(() => {
    jest.clearAllMocks();
    lookupMock.mockImplementation(async () => [{ address: "127.0.0.1", family: 4 }]);
    delivery = { id: "d1", organizationId: "org-1", integrationClientId: "client-1", eventId: "evt_qa", type: "call.summarized", payload: PAYLOAD, status: "PENDING", attempts: 0 };
    client = { webhookUrl: "https://hooks.example.com/voice", webhookSecretEncrypted: encryption.encrypt(SECRET) };
    globalThis.fetch = fetchMock as never;
  });
  afterEach(() => {
    process.env.NODE_ENV = originalEnv;
    jest.restoreAllMocks();
  });
  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  it("P6-BUG-1 (SSRF): in production a public-looking host name that resolves to a private address is not contacted", async () => {
    process.env.NODE_ENV = "production";
    fetchMock.mockResolvedValue({ status: 200, body: { cancel: jest.fn() } });

    await service.deliver("d1");

    // Either the request is refused, or it is made through a connection that re-checks the resolved address
    // (a custom `dispatcher`). A plain fetch to the host name trusts DNS and reaches 127.0.0.1.
    const plain = fetchMock.mock.calls.filter(([, init]) => !(init as any)?.dispatcher && !(init as any)?.agent);
    expect(plain).toHaveLength(0);
  });

  it("signs with the stored secret, with a fresh timestamp on every attempt", async () => {
    fetchMock.mockResolvedValue({ status: 500, body: { cancel: jest.fn() } });
    await service.deliver("d1");
    const first = fetchMock.mock.calls[0][1];
    const headerFirst = first.headers["x-agent-signature"] as string;
    expect(verifyWebhookSignature(SECRET, first.body, headerFirst, Math.floor(Date.now() / 1000))).toBe(true);
    expect(verifyWebhookSignature(`${SECRET}x`, first.body, headerFirst, Math.floor(Date.now() / 1000))).toBe(false);
    expect(verifyWebhookSignature(SECRET, `${first.body} `, headerFirst, Math.floor(Date.now() / 1000))).toBe(false);
    expect(first.headers["x-agent-event-id"]).toBe("evt_qa");
    expect(JSON.stringify(first.headers)).not.toContain(SECRET);
  });

  it("follows the retry schedule exactly: 1 attempt + 5 retries at 1m, 5m, 15m, 1h, 6h, then FAILED", async () => {
    fetchMock.mockResolvedValue({ status: 503, body: { cancel: jest.fn() } });
    const expectedDelays = [...WEBHOOK_RETRY_DELAYS_MS];
    expect(expectedDelays).toEqual([60_000, 300_000, 900_000, 3_600_000, 21_600_000]);
    expect(WEBHOOK_MAX_ATTEMPTS).toBe(6);

    for (let attempt = 1; attempt <= 6; attempt += 1) {
      const before = Date.now();
      await service.deliver("d1");
      expect(delivery.attempts).toBe(attempt);
      if (attempt <= 5) {
        expect(delivery.status).toBe("PENDING");
        const gap = (delivery.nextAttemptAt as Date).getTime() - before;
        expect(gap).toBeGreaterThanOrEqual(expectedDelays[attempt - 1]);
        expect(gap).toBeLessThan(expectedDelays[attempt - 1] + 5_000);
        expect(queue.enqueue).toHaveBeenLastCalledWith("d1", attempt + 1, expectedDelays[attempt - 1]);
      } else {
        expect(delivery.status).toBe("FAILED");
        expect(delivery.nextAttemptAt).toBeNull();
      }
    }
    expect(fetchMock).toHaveBeenCalledTimes(6);
    await service.deliver("d1"); // already FAILED: nothing more is sent
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it("does not follow redirects and counts a 3xx answer as a failed attempt", async () => {
    fetchMock.mockResolvedValue({ status: 302, headers: { get: () => "http://169.254.169.254/latest" }, body: { cancel: jest.fn() } });
    await service.deliver("d1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].redirect).toBe("manual");
    expect(delivery.status).toBe("PENDING");
    expect(delivery.lastStatusCode).toBe(302);
  });

  it("never logs or stores the secret, the URL or the payload, even when the network error message contains them", async () => {
    const spies = (["log", "warn", "error", "debug", "verbose"] as const).map((level) => jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined));
    const consoleSpies = (["log", "warn", "error"] as const).map((level) => jest.spyOn(console, level).mockImplementation(() => undefined));
    fetchMock.mockRejectedValue(new Error(`connect ECONNREFUSED https://hooks.example.com/voice secret=${SECRET} body=SENSITIVE-SUMMARY-TEXT`));
    await service.deliver("d1");
    const everything = JSON.stringify([...spies, ...consoleSpies].map((spy) => spy.mock.calls)) + JSON.stringify(delivery.lastError);
    for (const forbidden of [SECRET, "hooks.example.com", "SENSITIVE-SUMMARY-TEXT", "SENSITIVE-TRANSCRIPT-TEXT"]) {
      expect(everything).not.toContain(forbidden);
    }
  });

  it("is a no-op for a delivery that is already delivered or missing, and tolerates a client with the URL removed", async () => {
    delivery.status = "DELIVERED";
    await service.deliver("d1");
    expect(fetchMock).not.toHaveBeenCalled();
    delivery.status = "PENDING";
    client = { webhookUrl: null, webhookSecretEncrypted: encryption.encrypt(SECRET) };
    await service.deliver("d1");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(delivery.attempts).toBe(1);
  });
});
