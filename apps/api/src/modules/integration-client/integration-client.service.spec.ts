import { BadRequestException, NotFoundException } from "@nestjs/common";
import { PortEncryptionService } from "../port-request/port-encryption.service";
import { IntegrationClientService } from "./integration-client.service";
import { hashIntegrationKey } from "./integration-key";
import { validateWebhookUrl } from "./webhook-url";

const orgA = { organizationId: "org-a", userId: "user-a", email: "a@example.com", role: "ADMIN" as const };
const orgB = { organizationId: "org-b", userId: "user-b", email: "b@example.com", role: "ADMIN" as const };

describe("IntegrationClientService", () => {
  const config = { get: (key: string) => (key === "PORTING_ENCRYPTION_KEY" ? "unit-test-encryption-key" : undefined) };
  const encryption = new PortEncryptionService(config as never);
  const rows = new Map<string, Record<string, unknown>>();
  const prisma = {
    webhookDelivery: { updateMany: jest.fn(async () => ({ count: 0 })) },
    integrationClient: {
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = {
          id: `client-${rows.size + 1}`,
          active: true,
          lastUsedAt: null,
          revokedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        rows.set(row.id as string, row);
        return row;
      }),
      findMany: jest.fn(async ({ where }: { where: { organizationId: string } }) =>
        [...rows.values()].filter((row) => row.organizationId === where.organizationId),
      ),
      findFirst: jest.fn(async ({ where }: { where: { id: string; organizationId: string } }) => {
        const row = rows.get(where.id);
        return row && row.organizationId === where.organizationId ? row : null;
      }),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = { ...rows.get(where.id)!, ...data };
        rows.set(where.id, row);
        return row;
      }),
    },
    auditEvent: { create: jest.fn(async () => ({})) },
  };
  const service = new IntegrationClientService(prisma as never, encryption);

  beforeEach(() => {
    rows.clear();
    jest.clearAllMocks();
  });

  it("returns the full key and webhook secret once, and stores only a hash and encrypted secret", async () => {
    const created = await service.create(orgA, { name: "Sales CRM", webhookUrl: "https://crm.example.com/hook" });

    expect(created.key).toMatch(/^zak_live_/);
    expect(created.webhookSecret).toMatch(/^whsec_/);
    const stored = rows.get(created.id)!;
    expect(stored.keyHash).toBe(hashIntegrationKey(created.key));
    expect(stored.keyPrefix).toBe(created.key.slice(0, 16));
    expect(JSON.stringify(stored)).not.toContain(created.key);
    expect(JSON.stringify(stored)).not.toContain(created.webhookSecret);
    expect(encryption.decrypt(stored.webhookSecretEncrypted as string)).toBe(created.webhookSecret);

    const listed = await service.list(orgA);
    expect(JSON.stringify(listed)).not.toContain(created.key);
    expect(JSON.stringify(listed)).not.toContain("webhookSecretEncrypted");
    expect(listed[0]).toEqual(expect.objectContaining({ webhookSecretConfigured: true }));
  });

  it("lists, updates and revokes only the caller's organisation", async () => {
    const own = await service.create(orgA, { name: "A" });
    const other = await service.create(orgB, { name: "B" });

    expect((await service.list(orgA)).map((c) => c.id)).toEqual([own.id]);
    await expect(service.revoke(orgA, other.id)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.update(orgA, other.id, { name: "x" })).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.rotateWebhookSecret(orgA, other.id)).rejects.toBeInstanceOf(NotFoundException);
    expect(rows.get(other.id)!.active).toBe(true);

    const revoked = await service.revoke(orgA, own.id);
    expect(revoked.active).toBe(false);
    expect(revoked.revokedAt).toBeInstanceOf(Date);
  });

  it("sets and clears the webhook URL and rotates the secret", async () => {
    const created = await service.create(orgA, { name: "A" });
    const updated = await service.update(orgA, created.id, { webhookUrl: "https://crm.example.com/events" });
    expect(updated.webhookUrl).toBe("https://crm.example.com/events");
    const cleared = await service.update(orgA, created.id, { webhookUrl: null });
    expect(cleared.webhookUrl).toBeNull();

    const before = rows.get(created.id)!.webhookSecretEncrypted;
    const rotated = await service.rotateWebhookSecret(orgA, created.id);
    expect(rotated.webhookSecret).toMatch(/^whsec_/);
    expect(rows.get(created.id)!.webhookSecretEncrypted).not.toBe(before);
  });

  it("writes an audit event for create and revoke without secrets", async () => {
    const created = await service.create(orgA, { name: "A" });
    await service.revoke(orgA, created.id);
    const calls = prisma.auditEvent.create.mock.calls as unknown as Array<[{ data: Record<string, unknown> }]>;
    expect(calls.map(([arg]) => arg.data.action)).toEqual([
      "integration_client.created",
      "integration_client.revoked",
    ]);
    expect(JSON.stringify(calls)).not.toContain(created.key);
  });
});

describe("validateWebhookUrl", () => {
  it("accepts https and rejects credentials, bad schemes and private hosts in production", () => {
    expect(validateWebhookUrl("https://crm.example.com/a", true)).toBe("https://crm.example.com/a");
    expect(() => validateWebhookUrl("not a url", true)).toThrow(BadRequestException);
    expect(() => validateWebhookUrl("http://crm.example.com", true)).toThrow(BadRequestException);
    expect(() => validateWebhookUrl("https://user:pw@crm.example.com", true)).toThrow(BadRequestException);
    expect(() => validateWebhookUrl("https://127.0.0.1/x", true)).toThrow(BadRequestException);
    expect(() => validateWebhookUrl("https://192.168.1.5/x", true)).toThrow(BadRequestException);
    expect(() => validateWebhookUrl("https://localhost/x", true)).toThrow(BadRequestException);
    expect(() => validateWebhookUrl("ftp://crm.example.com", false)).toThrow(BadRequestException);
  });

  it("allows http localhost outside production", () => {
    expect(validateWebhookUrl("http://localhost:5000/hook", false)).toBe("http://localhost:5000/hook");
  });
});
