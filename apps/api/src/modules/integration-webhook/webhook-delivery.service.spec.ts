/* eslint-disable @typescript-eslint/no-explicit-any */
import { Logger } from "@nestjs/common";
import { PortEncryptionService } from "../port-request/port-encryption.service";
import { verifyWebhookSignature } from "./webhook-signature";
import { WebhookDeliveryService } from "./webhook-delivery.service";

const SECRET = "whsec_delivery-test-secret";
const PAYLOAD = { id: "evt_abc", type: "call.finished", callId: "call-1", status: "NO_ANSWER", transcript: [] };

describe("WebhookDeliveryService", () => {
  const encryption = new PortEncryptionService({ get: () => "unit-test-encryption-key" } as never);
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

  beforeEach(() => {
    jest.clearAllMocks();
    delivery = {
      id: "d1",
      organizationId: "org-1",
      integrationClientId: "client-1",
      eventId: "evt_abc",
      type: "call.finished",
      payload: PAYLOAD,
      status: "PENDING",
      attempts: 0,
    };
    client = {
      webhookUrl: "https://crm.example.com/hooks/voice",
      webhookSecretEncrypted: encryption.encrypt(SECRET),
    };
    globalThis.fetch = fetchMock as never;
  });
  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  it("posts the payload with a signature the CRM can verify, and marks it delivered", async () => {
    fetchMock.mockResolvedValue({ status: 200, body: { cancel: jest.fn() } });

    await service.deliver("d1");

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://crm.example.com/hooks/voice");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("manual");
    expect(init.headers["x-agent-event-id"]).toBe("evt_abc");
    expect(JSON.parse(init.body)).toEqual(PAYLOAD);
    expect(
      verifyWebhookSignature(SECRET, init.body, init.headers["x-agent-signature"], Math.floor(Date.now() / 1000)),
    ).toBe(true);
    expect(delivery).toMatchObject({ status: "DELIVERED", attempts: 1, lastStatusCode: 200 });
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it("retries after 1 min, 5 min, 15 min, 1 h and 6 h, then gives up after the sixth attempt", async () => {
    fetchMock.mockResolvedValue({ status: 500, body: { cancel: jest.fn() } });
    const delays: number[] = [];

    for (let attempt = 1; attempt <= 6; attempt += 1) {
      await service.deliver("d1");
      expect(delivery.attempts).toBe(attempt);
      if (attempt < 6) {
        expect(delivery.status).toBe("PENDING");
        const call = queue.enqueue.mock.calls[attempt - 1] as unknown as [string, number, number];
        expect(call[0]).toBe("d1");
        expect(call[1]).toBe(attempt + 1);
        delays.push(call[2]);
      }
    }

    expect(delays).toEqual([60_000, 300_000, 900_000, 3_600_000, 21_600_000]);
    expect(delivery.status).toBe("FAILED");
    expect(delivery.nextAttemptAt).toBeNull();
    expect(queue.enqueue).toHaveBeenCalledTimes(5);
    expect(fetchMock).toHaveBeenCalledTimes(6);
    // A finished delivery is never attempted again.
    await service.deliver("d1");
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it("signs each attempt with a fresh timestamp but keeps the same event id", async () => {
    fetchMock.mockResolvedValue({ status: 503, body: { cancel: jest.fn() } });
    jest.useFakeTimers({ now: new Date("2026-12-09T10:00:00Z") });
    await service.deliver("d1");
    jest.setSystemTime(new Date("2026-12-09T16:00:00Z"));
    await service.deliver("d1");
    jest.useRealTimers();

    const [first, second] = fetchMock.mock.calls.map((call) => call[1]);
    expect(first.headers["x-agent-signature"]).not.toBe(second.headers["x-agent-signature"]);
    expect(first.headers["x-agent-event-id"]).toBe(second.headers["x-agent-event-id"]);
    expect(first.headers["x-agent-signature"]).toMatch(/^t=1796810400,/);
    expect(second.headers["x-agent-signature"]).toMatch(/^t=1796832000,/);
  });

  it("counts network errors, redirects and missing configuration as failures that get retried", async () => {
    fetchMock.mockRejectedValueOnce(new Error("connect ECONNREFUSED crm.example.com"));
    await service.deliver("d1");
    expect(delivery).toMatchObject({ status: "PENDING", attempts: 1 });
    expect(delivery.lastError).not.toContain("crm.example.com");

    fetchMock.mockResolvedValueOnce({ status: 302, body: { cancel: jest.fn() } });
    await service.deliver("d1");
    expect(delivery.attempts).toBe(2);

    client = { webhookUrl: null, webhookSecretEncrypted: null };
    await service.deliver("d1");
    expect(delivery.attempts).toBe(3);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(queue.enqueue).toHaveBeenCalledTimes(3);
  });

  it("never logs the secret, the payload or the URL", async () => {
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    fetchMock.mockRejectedValue(new Error("boom https://crm.example.com/hooks/voice"));
    await service.deliver("d1");
    const logged = JSON.stringify(warn.mock.calls) + JSON.stringify(prisma.webhookDelivery.update.mock.calls);
    expect(logged).not.toContain(SECRET);
    expect(logged).not.toContain("NO_ANSWER");
    expect(logged).not.toContain("crm.example.com");
    warn.mockRestore();
  });

  it("drops a queued delivery of a revoked client without contacting the receiver", async () => {
    client = { ...client, active: false };
    await service.deliver("d1");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(delivery.status).toBe("FAILED");
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it("recoverPending pages through every pending delivery, not only the first 200", async () => {
    const ids = Array.from({ length: 450 }, (_, i) => `d${String(i).padStart(4, "0")}`);
    prisma.webhookDelivery.findMany.mockImplementation((async ({ take, cursor, skip }: any) => {
      const start = cursor ? ids.indexOf(cursor.id) + (skip ?? 0) : 0;
      return ids.slice(start, start + take).map((id) => ({ id, attempts: 0, nextAttemptAt: null }));
    }) as never);
    await service.recoverPending();
    expect(queue.enqueue).toHaveBeenCalledTimes(450);
    expect(new Set(queue.enqueue.mock.calls.map((call: any[]) => call[0])).size).toBe(450);
    prisma.webhookDelivery.findMany.mockImplementation((async () => []) as never);
  });

  it("registers itself as the queue processor", () => {
    service.onModuleInit();
    expect(queue.setProcessor).toHaveBeenCalledTimes(1);
  });
});
