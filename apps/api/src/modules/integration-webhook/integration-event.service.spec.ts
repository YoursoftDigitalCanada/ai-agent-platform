/* eslint-disable @typescript-eslint/no-explicit-any */
import { IntegrationEventService } from "./integration-event.service";

const BODY = { callId: "out-1", status: "NO_ANSWER", transcript: [] };

function setup(outbound: Record<string, unknown> | null, client: Record<string, unknown> | null = {
  webhookUrl: "https://crm.example.com/hook",
  webhookSecretEncrypted: "enc",
}) {
  const created: Array<Record<string, any>> = [];
  const prisma = {
    outboundCall: { findFirst: jest.fn(async () => outbound) },
    integrationClient: { findFirst: jest.fn(async () => client) },
    webhookDelivery: {
      create: jest.fn(async ({ data }: { data: Record<string, any> }) => {
        if (created.some((row) => row.eventId === data.eventId)) throw Object.assign(new Error("dup"), { code: "P2002" });
        created.push(data);
        return { id: `delivery-${created.length}` };
      }),
      findFirst: jest.fn(),
    },
  };
  const bodies = { build: jest.fn(async () => BODY) };
  const queue = { enqueue: jest.fn(async () => undefined) };
  return { service: new IntegrationEventService(prisma as never, bodies as never, queue as never), prisma, bodies, queue, created };
}

const crmCall = { id: "out-1", integrationClientId: "client-1", metadata: { source: "CRM", crm: { lead: {} } } };

describe("IntegrationEventService", () => {
  it("sends nothing for a call that did not come from the CRM", async () => {
    for (const outbound of [
      null, // the query filters on integrationClientId, so a plain call is not found
      { id: "out-2", integrationClientId: null, metadata: {} },
      { id: "out-3", integrationClientId: "client-1", metadata: { source: "CAMPAIGN" } },
    ]) {
      const { service, prisma, queue } = setup(outbound);
      expect(await service.emitFinished("org-1", "out-x", "COMPLETED")).toBeNull();
      expect(await service.emitSummarized("org-1", "call-x", new Date())).toBeNull();
      expect(prisma.webhookDelivery.create).not.toHaveBeenCalled();
      expect(queue.enqueue).not.toHaveBeenCalled();
    }
    const { service, prisma } = setup(null);
    await service.emitFinished("org-1", "out-x", "COMPLETED");
    expect(prisma.outboundCall.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ organizationId: "org-1", integrationClientId: { not: null } }),
      }),
    );
  });

  it("creates one delivery per event and queues it immediately", async () => {
    const { service, queue, created } = setup(crmCall);

    const result = await service.emitFinished("org-1", "out-1", "NO_ANSWER");

    expect(result?.eventId).toMatch(/^evt_[0-9a-f]{32}$/);
    expect(created[0]).toMatchObject({
      organizationId: "org-1",
      integrationClientId: "client-1",
      type: "call.finished",
      callId: "out-1",
      payload: { id: result?.eventId, type: "call.finished", callId: "out-1", status: "NO_ANSWER" },
    });
    expect(queue.enqueue).toHaveBeenCalledWith("delivery-1", 1, 0);
  });

  it("does not send the same event twice (repeated provider callbacks)", async () => {
    const { service, queue, created } = setup(crmCall);
    await service.emitFinished("org-1", "out-1", "COMPLETED");
    expect(await service.emitFinished("org-1", "out-1", "COMPLETED")).toBeNull();
    expect(created).toHaveLength(1);
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
  });

  it("emits a new call.summarized for each generated summary", async () => {
    const { service, created } = setup(crmCall);
    await service.emitSummarized("org-1", "call-1", new Date("2026-12-09T10:00:00Z"));
    await service.emitSummarized("org-1", "call-1", new Date("2026-12-09T10:05:00Z"));
    expect(created.map((row) => row.type)).toEqual(["call.summarized", "call.summarized"]);
    expect(new Set(created.map((row) => row.eventId)).size).toBe(2);
  });

  it("sends nothing when the client has no webhook URL or secret", async () => {
    const { service, prisma } = setup(crmCall, { webhookUrl: null, webhookSecretEncrypted: "enc" });
    expect(await service.emitFinished("org-1", "out-1", "COMPLETED")).toBeNull();
    expect(prisma.webhookDelivery.create).not.toHaveBeenCalled();
  });

  it("sends nothing and creates no delivery for a revoked client", async () => {
    const { service, prisma, queue } = setup(crmCall, { webhookUrl: "https://crm.example.com/hook", webhookSecretEncrypted: "enc", active: false });
    expect(await service.emitFinished("org-1", "out-1", "COMPLETED")).toBeNull();
    expect(prisma.webhookDelivery.create).not.toHaveBeenCalled();
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it("never throws into call handling", async () => {
    const { service, prisma } = setup(crmCall);
    prisma.outboundCall.findFirst.mockRejectedValue(new Error("db down"));
    await expect(service.emitFinished("org-1", "out-1", "COMPLETED")).resolves.toBeNull();
  });
});
