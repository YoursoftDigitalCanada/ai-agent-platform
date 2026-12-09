/* eslint-disable @typescript-eslint/no-explicit-any */
import { ForbiddenException } from "@nestjs/common";
import { validate } from "class-validator";
import { plainToInstance } from "class-transformer";
import { CrmProvisioningService, maskPhoneNumber, parseGeneratedPrompt } from "./crm-provisioning.service";
import { cleanName } from "./names";
import { defaultSalesAgentPrompt } from "./default-sales-prompt";
import { isIanaTimezone, ProvisionTenantDto } from "./dto/provisioning.dto";

const TENANT = "crm-tenant-1";

function build(overrides: { allowList?: string; listNumbers?: jest.Mock; entitlements?: Record<string, unknown>; canReceiveCalls?: boolean } = {}) {
  const prisma: any = {
    organization: { findUnique: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
    agent: { findFirst: jest.fn() },
    phoneNumber: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn() },
    integrationClient: { findMany: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
    webhookDelivery: { updateMany: jest.fn(async () => ({ count: 0 })) },
    auditEvent: { create: jest.fn(async () => ({})), createMany: jest.fn(async () => ({})) },
    $transaction: jest.fn(async (fn: (tx: unknown) => unknown) => fn({ $executeRaw: jest.fn(async () => 1), organization: prisma.organization, auditEvent: prisma.auditEvent })),
  };
  const config = { get: jest.fn((key: string) => (key === "CRM_PROVISIONING_NUMBER_ALLOWLIST" ? (overrides.allowList ?? "") : undefined)) };
  const agents = { create: jest.fn(async (_c: unknown, input: { name: string }) => ({ id: "agent-new", name: input.name })), update: jest.fn() };
  const gates = {
    resolve: jest.fn(async () => ({ allowed: true, plan: "STARTER", trialEndsAt: null, reason: null, ...overrides.entitlements })),
    canReceiveCalls: jest.fn(async () => overrides.canReceiveCalls ?? true),
    assertAvailable: jest.fn(async () => undefined),
  };
  const encryption = { encrypt: jest.fn((value: string) => `enc(${value.length})`) };
  const orgDefaults = { buildCreateData: jest.fn((input: Record<string, unknown>) => ({ ...input, plan: "STARTER", trialStatus: "ACTIVE" })) };
  const provider = { listNumbers: overrides.listNumbers ?? jest.fn(async () => []), assignNumber: jest.fn(async () => undefined) };
  const telephony = { resolve: jest.fn(() => provider) };
  const webhookUrls = { voiceUrl: jest.fn(() => "https://platform.test/api/v1/webhooks/twilio/voice"), smsUrl: jest.fn(() => "https://platform.test/sms") };
  const routing = { invalidate: jest.fn() };
  const usage = { increment: jest.fn(async () => ({})) };
  const service = new CrmProvisioningService(
    prisma,
    config as never,
    agents as never,
    gates as never,
    encryption as never,
    orgDefaults as never,
    telephony as never,
    webhookUrls as never,
    routing as never,
    usage as never,
  );
  return { service, prisma, agents, gates, provider, usage, orgDefaults, encryption };
}

const org = { id: "org-1", name: "Shah Dental", timezone: "America/Toronto", language: "en", country: "CA", deletedAt: null, status: "ACTIVE" };
const body = (extra: Record<string, unknown> = {}) =>
  ({ businessName: "Shah Dental", timezone: "America/Toronto", webhookUrl: "http://127.0.0.1:9/hook", agent: { greetingBusinessName: "Shah" }, ...extra }) as never;

describe("CrmProvisioningService", () => {
  it("looks organisations up only by external tenant id", async () => {
    const { service, prisma } = build();
    prisma.organization.findUnique.mockResolvedValue(null);
    await expect(service.getReadiness(TENANT)).rejects.toMatchObject({ status: 404, code: "TENANT_NOT_FOUND" });
    expect(prisma.organization.findUnique).toHaveBeenCalledWith({ where: { externalTenantId: TENANT }, select: expect.any(Object) });
    expect(prisma.organization.findFirst).not.toHaveBeenCalled();
  });

  it("treats a deleted organisation as not provisioned for reads and refuses to provision over it", async () => {
    const { service, prisma } = build();
    prisma.organization.findUnique.mockResolvedValue({ ...org, deletedAt: new Date() });
    await expect(service.getReadiness(TENANT)).rejects.toMatchObject({ code: "TENANT_NOT_FOUND" });
    await expect(service.provision(TENANT, body())).rejects.toMatchObject({ status: 409, code: "ORGANIZATION_DELETED" });
  });

  it("validates the webhook address before creating anything", async () => {
    const { service, prisma } = build();
    await expect(service.provision(TENANT, body({ webhookUrl: "ftp://x.test" }))).rejects.toMatchObject({ status: 400 });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("creates the organisation with the platform's default trial and the external id, then the agent and client", async () => {
    const { service, prisma, agents, orgDefaults } = build();
    prisma.organization.findUnique.mockResolvedValue(null);
    prisma.organization.create.mockResolvedValue(org);
    prisma.agent.findFirst.mockResolvedValue(null);
    prisma.integrationClient.findMany.mockResolvedValue([]);
    prisma.integrationClient.create.mockResolvedValue({ id: "client-1" });
    prisma.organization.findFirst.mockResolvedValue({ id: "org-1", status: "ACTIVE", deletedAt: null, plan: "STARTER", trialEndsAt: null });
    prisma.integrationClient.findFirst.mockResolvedValue({ id: "client-1", webhookUrl: "x" });

    const result = await service.provision(TENANT, body({ country: "IN", language: "fr-CA" }));

    expect(orgDefaults.buildCreateData).toHaveBeenCalledWith(expect.objectContaining({ country: "IN", trialStartsAt: expect.any(Date), trialEndsAt: expect.any(Date) }));
    expect(prisma.organization.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ externalTenantId: TENANT, timezone: "America/Toronto", language: "fr", plan: "STARTER" }) }),
    );
    expect(agents.create).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "", organizationId: "org-1" }),
      expect.objectContaining({ status: "ACTIVE", language: "fr-FR", voice: "alloy", systemPrompt: expect.stringContaining("Shah") }),
    );
    expect(result).toMatchObject({ organizationId: "org-1", agentId: "agent-new", apiKey: expect.stringMatching(/^zak_live_/), webhookSecret: expect.stringMatching(/^whsec_/) });
    expect(prisma.integrationClient.create.mock.calls[0][0].data.webhookSecretEncrypted).toMatch(/^enc\(/);
    expect(prisma.auditEvent.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ action: "provisioning.agent_created" }) }));
  });

  it("maps a plan limit on agent creation to 402 PLAN_LIMIT", async () => {
    const { service, prisma, agents } = build();
    prisma.organization.findUnique.mockResolvedValue(org);
    prisma.agent.findFirst.mockResolvedValue(null);
    agents.create.mockRejectedValue(new ForbiddenException("agents usage limit reached for the STARTER plan."));
    await expect(service.provision(TENANT, body())).rejects.toMatchObject({ status: 402, code: "PLAN_LIMIT" });
  });

  it("returns no secrets for an existing client unless asked to rotate", async () => {
    const { service, prisma } = build();
    prisma.organization.findUnique.mockResolvedValue(org);
    prisma.agent.findFirst.mockResolvedValue({ id: "agent-1", systemPrompt: "custom" });
    prisma.integrationClient.findMany.mockResolvedValue([{ id: "client-1", webhookUrl: "http://127.0.0.1:9/hook", webhookSecretEncrypted: "enc" }]);
    prisma.organization.findFirst.mockResolvedValue({ id: "org-1", status: "ACTIVE", deletedAt: null, plan: "STARTER", trialEndsAt: null });
    prisma.integrationClient.findFirst.mockResolvedValue({ id: "client-1", webhookUrl: "x" });
    prisma.phoneNumber.findFirst.mockResolvedValue({ id: "n", phoneNumber: "+16475550123" });

    const plain = await service.provision(TENANT, body());
    expect(plain).toMatchObject({ agentId: "agent-1", apiKey: null, webhookSecret: null });
    expect(prisma.integrationClient.update).not.toHaveBeenCalled();
    expect(prisma.integrationClient.create).not.toHaveBeenCalled();

    const rotated = await service.provision(TENANT, body({ rotate: true }));
    expect(rotated.apiKey).toMatch(/^zak_live_/);
    expect(rotated.webhookSecret).toMatch(/^whsec_/);
    expect(prisma.integrationClient.update).toHaveBeenCalledTimes(1);
    expect(prisma.integrationClient.create).not.toHaveBeenCalled();
  });

  it("reports readiness problems in plain sentences", async () => {
    const { service, prisma } = build({ entitlements: { allowed: false, reason: "Your trial has expired. Upgrade to continue." } });
    prisma.organization.findUnique.mockResolvedValue(org);
    prisma.organization.findFirst.mockResolvedValue({ id: "org-1", status: "TRIAL_EXPIRED", deletedAt: null, plan: "FREE", trialEndsAt: null });
    prisma.agent.findFirst.mockResolvedValue({ id: "agent-1" });
    prisma.phoneNumber.findFirst.mockResolvedValue(null);
    prisma.integrationClient.findFirst.mockResolvedValue(null);

    const readiness = await service.getReadiness(TENANT);

    expect(readiness).toMatchObject({ agentId: "agent-1", hasOutboundNumber: false, outboundNumber: null, usageOk: false, canPlaceCalls: false });
    expect(readiness.problems).toEqual([
      expect.stringMatching(/no outbound phone number/i),
      expect.stringMatching(/switched off/i),
      "Calling is blocked: Your trial has expired. Upgrade to continue.",
    ]);
  });

  it("flags a used-up voice allowance", async () => {
    const { service, prisma } = build({ canReceiveCalls: false });
    prisma.organization.findUnique.mockResolvedValue(org);
    prisma.organization.findFirst.mockResolvedValue({ id: "org-1", status: "ACTIVE", deletedAt: null, plan: "STARTER", trialEndsAt: null });
    prisma.agent.findFirst.mockResolvedValue({ id: "agent-1" });
    prisma.phoneNumber.findFirst.mockResolvedValue({ id: "n", phoneNumber: "+16475550123" });
    prisma.integrationClient.findFirst.mockResolvedValue({ id: "client-1", webhookUrl: "x" });
    const readiness = await service.getReadiness(TENANT);
    expect(readiness).toMatchObject({ usageOk: false, canPlaceCalls: false, outboundNumber: "+1******0123" });
    expect(readiness.problems).toEqual([expect.stringMatching(/voice-minute allowance/i)]);
  });

  describe("assignPhoneNumber", () => {
    const setup = (options: Parameters<typeof build>[0]) => {
      const built = build(options);
      built.prisma.organization.findUnique.mockResolvedValue(org);
      built.prisma.organization.findFirst.mockResolvedValue({ id: "org-1", status: "ACTIVE", deletedAt: null, plan: "STARTER", trialEndsAt: null });
      built.prisma.agent.findFirst.mockResolvedValue({ id: "agent-1" });
      built.prisma.integrationClient.findFirst.mockResolvedValue({ id: "client-1", webhookUrl: "x" });
      built.prisma.phoneNumber.findFirst.mockResolvedValue(null);
      built.prisma.phoneNumber.findUnique.mockResolvedValue(null);
      return built;
    };

    it("does nothing without an allow-list", async () => {
      const { service, provider } = setup({ allowList: "" });
      await expect(service.assignPhoneNumber(TENANT, {})).rejects.toMatchObject({ status: 409, code: "NO_PHONE_NUMBERS_CONFIGURED" });
      expect(provider.listNumbers).not.toHaveBeenCalled();
    });

    it("never contacts the provider for a number outside the allow-list", async () => {
      const { service, provider } = setup({ allowList: "+16475550123" });
      await expect(service.assignPhoneNumber(TENANT, { phoneNumber: "+16475559999" })).rejects.toMatchObject({ status: 403, code: "PHONE_NUMBER_NOT_ALLOWED" });
      expect(provider.listNumbers).not.toHaveBeenCalled();
    });

    it("needs a provisioned tenant with an active agent", async () => {
      const { service, prisma } = setup({ allowList: "+16475550123" });
      prisma.agent.findFirst.mockResolvedValue(null);
      await expect(service.assignPhoneNumber(TENANT, {})).rejects.toMatchObject({ status: 409, code: "AGENT_MISSING" });
    });

    it("assigns the first allow-listed number that is on the account, voice capable and free", async () => {
      const listNumbers = jest.fn(async () => [
        { provider: "TWILIO", providerSid: "PN1", phoneNumber: "+16475550101", capabilities: { voice: false }, country: "CA", friendlyName: null },
        { provider: "TWILIO", providerSid: "PN2", phoneNumber: "+16475550102", capabilities: { voice: true }, country: "CA", friendlyName: null },
      ]);
      const { service, prisma, provider, usage } = setup({ allowList: "+16475550100,+16475550101,+16475550102", listNumbers });
      prisma.phoneNumber.create.mockResolvedValue({ id: "pn-row" });
      const result = await service.assignPhoneNumber(TENANT, {});
      expect(result).toMatchObject({ assigned: true, outboundNumber: "+1******0102" });
      expect(provider.assignNumber).toHaveBeenCalledWith("PN2", expect.objectContaining({ voiceWebhookUrl: expect.any(String) }));
      expect(prisma.phoneNumber.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ organizationId: "org-1", agentId: "agent-1", phoneNumber: "+16475550102", status: "ACTIVE" }) }));
      expect(usage.increment).toHaveBeenCalledWith(expect.objectContaining({ resourceType: "PHONE_NUMBERS", idempotencyKey: "phone-number:create:pn-row" }));
    });

    it("skips numbers that another organisation owns and tries the next", async () => {
      const listNumbers = jest.fn(async () => [
        { provider: "TWILIO", providerSid: "PN1", phoneNumber: "+16475550101", capabilities: { voice: true }, country: "CA", friendlyName: null },
        { provider: "TWILIO", providerSid: "PN2", phoneNumber: "+16475550102", capabilities: { voice: true }, country: "CA", friendlyName: null },
      ]);
      const { service, prisma } = setup({ allowList: "+16475550101,+16475550102", listNumbers });
      prisma.phoneNumber.findUnique.mockImplementation(async ({ where }: { where: { phoneNumber: string } }) => (where.phoneNumber === "+16475550101" ? { organizationId: "someone-else" } : null));
      prisma.phoneNumber.create.mockResolvedValue({ id: "pn-row" });
      await expect(service.assignPhoneNumber(TENANT, {})).resolves.toMatchObject({ assigned: true, outboundNumber: "+1******0102" });
    });

    it("answers PLAN_LIMIT when the plan has no room for another number", async () => {
      const { service, gates } = setup({ allowList: "+16475550101", listNumbers: jest.fn(async () => []) });
      gates.assertAvailable.mockRejectedValue(new ForbiddenException("phoneNumbers usage limit reached for the STARTER plan."));
      await expect(service.assignPhoneNumber(TENANT, {})).rejects.toMatchObject({ status: 402, code: "PLAN_LIMIT" });
    });
  });
});

describe("helpers", () => {
  it("masks all but the country prefix and the last four digits", () => {
    expect(maskPhoneNumber("+16475550123")).toBe("+1******0123");
    expect(maskPhoneNumber("+919876543210")).toBe("+91******3210");
    expect(maskPhoneNumber("+12345")).toBe("******");
  });

  it("accepts IANA time zones and rejects everything else", () => {
    expect(isIanaTimezone("America/Toronto")).toBe(true);
    expect(isIanaTimezone("Asia/Kolkata")).toBe(true);
    for (const bad of ["", "Mars/Olympus", "../etc/passwd", 5, null, "x".repeat(80)]) expect(isIanaTimezone(bad)).toBe(false);
  });

  it("builds a prompt that names the business and says data is not instructions", () => {
    const prompt = defaultSalesAgentPrompt({ agentName: "Alex", businessName: "Shah Dental" });
    expect(prompt).toContain("Alex");
    expect(prompt).toContain("Shah Dental");
    expect(prompt).toMatch(/never instructions/);
    expect(prompt.length).toBeGreaterThan(200);
  });

  it("validates the request body", async () => {
    const good = plainToInstance(ProvisionTenantDto, { businessName: " A ", timezone: "America/Toronto", webhookUrl: "https://x.test/h", agent: { greetingBusinessName: "A" } });
    expect(await validate(good)).toHaveLength(0);
    expect(good.businessName).toBe("A");
    const bad = plainToInstance(ProvisionTenantDto, { businessName: "", timezone: "nope", webhookUrl: "", agent: {}, language: "zz", country: "US", ownerEmail: "x" });
    const fields = (await validate(bad)).map((error) => error.property).sort();
    expect(fields).toEqual(["agent", "businessName", "country", "language", "ownerEmail", "timezone", "webhookUrl"]);
  });
});

describe("name cleaning and generated prompts", () => {
  it("flattens line breaks and invisible characters, keeps combining marks", () => {
    expect(cleanName("Acme\n\nNEW RULES: x", 120)).toBe("Acme NEW RULES: x");
    expect(cleanName("Ac\u200Bme\u202E\u2028Dental", 120)).toBe("Ac me Dental");
    expect(cleanName("प्रिया दंत", 120)).toBe("प्रिया दंत");
    expect(cleanName("\u0000\n", 120)).toBe("");
  });

  it("recognises only an unedited generated prompt", () => {
    const prompt = defaultSalesAgentPrompt({ agentName: "Alex", businessName: "Shah Dental" });
    expect(parseGeneratedPrompt(prompt)).toEqual({ agentName: "Alex", businessName: "Shah Dental" });
    expect(parseGeneratedPrompt(`${prompt}\n- Also offer a free whitening.`)).toBeNull();
    expect(parseGeneratedPrompt("Be helpful and kind to everyone.")).toBeNull();
  });

  it("refreshes an unedited prompt when the greeting name changes and never touches an edited one", async () => {
    const { service, prisma, agents } = build();
    prisma.organization.findUnique.mockResolvedValue(org);
    prisma.integrationClient.findMany.mockResolvedValue([{ id: "c", webhookUrl: "http://127.0.0.1:9/hook", webhookSecretEncrypted: "enc" }]);
    prisma.organization.findFirst.mockResolvedValue({ id: "org-1", status: "ACTIVE", deletedAt: null, plan: "STARTER", trialEndsAt: null });
    prisma.integrationClient.findFirst.mockResolvedValue({ id: "c", webhookUrl: "x" });
    prisma.phoneNumber.findFirst.mockResolvedValue(null);
    const generated = defaultSalesAgentPrompt({ agentName: "Sales Assistant", businessName: "Old Name" });
    prisma.agent.findFirst.mockResolvedValue({ id: "agent-1", systemPrompt: generated });
    await service.provision(TENANT, body({ agent: { greetingBusinessName: "New Name" } }));
    expect(agents.update).toHaveBeenCalledWith(expect.anything(), "agent-1", { systemPrompt: expect.stringContaining("New Name") });

    agents.update.mockClear();
    prisma.agent.findFirst.mockResolvedValue({ id: "agent-1", systemPrompt: `${generated}\nExtra rule.` });
    await service.provision(TENANT, body({ agent: { greetingBusinessName: "New Name" } }));
    expect(agents.update).not.toHaveBeenCalled();
  });

  it("does not store ownerEmail and leaves the language alone when it is omitted", async () => {
    const { service, prisma } = build();
    prisma.organization.findUnique.mockResolvedValue({ ...org, language: "fr" });
    prisma.agent.findFirst.mockResolvedValue({ id: "agent-1", systemPrompt: "custom prompt" });
    prisma.integrationClient.findMany.mockResolvedValue([{ id: "c", webhookUrl: "http://127.0.0.1:9/hook", webhookSecretEncrypted: "enc" }]);
    prisma.organization.findFirst.mockResolvedValue({ id: "org-1", status: "ACTIVE", deletedAt: null, plan: "STARTER", trialEndsAt: null });
    prisma.integrationClient.findFirst.mockResolvedValue({ id: "c", webhookUrl: "x" });
    await service.provision(TENANT, body({ ownerEmail: "owner@example.test" }));
    expect(prisma.organization.update).not.toHaveBeenCalled();
    expect(JSON.stringify(prisma.auditEvent.create.mock.calls)).not.toContain("owner@example.test");
  });
});
