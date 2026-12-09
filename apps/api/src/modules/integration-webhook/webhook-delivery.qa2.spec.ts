/* eslint-disable @typescript-eslint/no-explicit-any */
import { PortEncryptionService } from "../port-request/port-encryption.service";
import { WebhookDeliveryService } from "./webhook-delivery.service";

/** QA round 2: recoverPending pages through every pending delivery. */
describe("QA2 recoverPending paging", () => {
  const encryption = new PortEncryptionService({ get: () => "qa2-key" } as never);
  const makeService = (total: number) => {
    const rows = Array.from({ length: total }, (_, i) => ({ id: `d${String(i).padStart(5, "0")}`, attempts: i % 3, nextAttemptAt: i % 2 ? new Date(Date.now() + 60_000) : null }));
    const findMany = jest.fn(async (args: any) => {
      let list = rows;
      if (args.cursor) list = rows.slice(rows.findIndex((r) => r.id === args.cursor.id) + (args.skip ?? 0));
      return list.slice(0, args.take);
    });
    const queue = { setProcessor: jest.fn(), enqueue: jest.fn(async () => undefined) };
    return { service: new WebhookDeliveryService({ webhookDelivery: { findMany } } as never, queue as never, encryption), queue, findMany };
  };
  it.each([0, 1, 199, 200, 201, 450, 1000])("enqueues each of %i pending deliveries exactly once", async (total) => {
    const { service, queue } = makeService(total);
    await service.recoverPending();
    const ids = queue.enqueue.mock.calls.map((c: any[]) => c[0]);
    expect(ids).toHaveLength(total);
    expect(new Set(ids).size).toBe(total);
  });
  it("uses the next attempt number and a non-negative delay", async () => {
    const { service, queue } = makeService(4);
    await service.recoverPending();
    for (const [, attempt, delay] of queue.enqueue.mock.calls as any[][]) {
      expect(attempt).toBeGreaterThanOrEqual(1);
      expect(delay).toBeGreaterThanOrEqual(0);
    }
  });
});
