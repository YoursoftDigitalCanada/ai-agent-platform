/* eslint-disable @typescript-eslint/no-explicit-any */
import { TwilioAccountProblemError } from "../twilio/twilio-account-errors";
import { OutboundCallService } from "./outbound-call.service";
import { IntegrationCrmService } from "../integration-crm/integration-crm.service";

const OWN_SID = `AC${"1".repeat(32)}`;

describe("outbound calls of a business with its own Twilio account", () => {
  const prisma: any = {
    customerProfile: { findFirst: jest.fn(async () => ({ id: "customer-1", phone: "+14165550100", contactId: "contact-1" })) },
    agent: { findFirst: jest.fn(async () => ({ id: "agent-1" })) },
    phoneNumber: { findFirst: jest.fn(async () => ({ id: "phone-1", phoneNumber: "+14165550001" })) },
    lead: { findFirst: jest.fn(async () => null) },
    outboundCall: {
      count: jest.fn(async () => 0),
      create: jest.fn(async () => ({ id: "out-1", organizationId: "org-1", customerProfileId: "customer-1", reasonDescription: "x", createdAt: new Date() })),
      update: jest.fn(async () => ({ id: "out-1", organizationId: "org-1", customerProfileId: "customer-1" })),
    },
    call: { upsert: jest.fn(async () => ({ id: "call-1" })) },
    auditEvent: { create: jest.fn() },
  };
  const provider = { startCall: jest.fn(), cancelCall: jest.fn(), leaveVoicemailOrHangUp: jest.fn() };
  const credentials = { assertUsable: jest.fn(), accountScope: jest.fn() };
  const service = new OutboundCallService(
    prisma, provider as never, { resolveCustomer: jest.fn() } as never, undefined, undefined, undefined, undefined, undefined, credentials as never,
  );
  const input = { customerProfileId: "customer-1", agentId: "agent-1", reasonDescription: "x" };

  beforeEach(() => {
    jest.clearAllMocks();
    credentials.assertUsable.mockResolvedValue(undefined);
    credentials.accountScope.mockResolvedValue(null);
    provider.startCall.mockResolvedValue({ providerCallSid: "CA1", status: "queued" });
  });

  it("selects only numbers of the business's own account", async () => {
    credentials.accountScope.mockResolvedValue(OWN_SID);
    await service.create({ organizationId: "org-1" }, input);
    expect(prisma.phoneNumber.findFirst.mock.calls[0][0].where).toMatchObject({ organizationId: "org-1", twilioAccountSid: OWN_SID });
    expect(provider.startCall).toHaveBeenCalledWith({ organizationId: "org-1", to: "+14165550100", from: "+14165550001" });
  });

  it("selects only platform-account numbers for an organisation without its own account (unchanged)", async () => {
    await service.create({ organizationId: "org-1" }, input);
    expect(prisma.phoneNumber.findFirst.mock.calls[0][0].where.twilioAccountSid).toBeNull();
  });

  it("refuses to place a call while the account is known to be broken, before creating anything", async () => {
    credentials.assertUsable.mockRejectedValue(new TwilioAccountProblemError("The Twilio account is not active."));
    await expect(service.create({ organizationId: "org-1" }, input)).rejects.toMatchObject({ code: "TWILIO_ACCOUNT_PROBLEM", status: 422 });
    expect(prisma.outboundCall.create).not.toHaveBeenCalled();
    expect(provider.startCall).not.toHaveBeenCalled();
  });

  it("answers an account-level refusal during the call with the distinct code, marks the call failed and does not retry", async () => {
    provider.startCall.mockRejectedValue(new TwilioAccountProblemError("The Twilio account has insufficient funds."));
    await expect(service.create({ organizationId: "org-1" }, input)).rejects.toMatchObject({ code: "TWILIO_ACCOUNT_PROBLEM" });
    expect(provider.startCall).toHaveBeenCalledTimes(1);
    expect(prisma.outboundCall.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "FAILED", lastError: "The Twilio account has insufficient funds." }) }),
    );
  });

  it("marks a test call so no CRM webhook or sales outcome can follow", async () => {
    await service.create({ organizationId: "org-1" }, { ...input, source: "TEST" });
    const data = prisma.outboundCall.create.mock.calls[0][0].data;
    expect(data.metadata).toMatchObject({ source: "TEST", testCall: true });
    expect(data.metadata.crm).toBeUndefined();
    expect(data.integrationClientId).toBeUndefined();
  });

  it("limits a status callback signed by a business's account to that organisation's calls", async () => {
    prisma.outboundCall.findFirst = jest.fn(async () => null);
    await expect(service.handleStatusCallback({ providerCallSid: "CA1", callStatus: "completed", organizationId: "org-2" })).rejects.toThrow("Outbound call not found");
    expect(prisma.outboundCall.findFirst.mock.calls[0][0].where).toEqual({ providerCallSid: "CA1", organizationId: "org-2" });
    await expect(service.handleStatusCallback({ providerCallSid: "CA1", callStatus: "completed" })).rejects.toThrow();
    expect(prisma.outboundCall.findFirst.mock.calls[1][0].where).toEqual({ providerCallSid: "CA1" });
  });

  describe("CRM start", () => {
    it("answers TWILIO_ACCOUNT_PROBLEM for a broken account and counts only the account's own numbers", async () => {
      const crmPrisma: any = {
        agent: { findFirst: jest.fn(async () => ({ id: "agent-1" })) },
        phoneNumber: { findFirst: jest.fn(async () => ({ id: "n" })) },
        outboundCall: { findFirst: jest.fn(async () => null) },
        organization: { findFirst: jest.fn(async () => ({ timezone: "America/Toronto" })) },
      };
      const creds = { assertUsable: jest.fn(), accountScope: jest.fn(async () => OWN_SID) };
      const crm = new IntegrationCrmService(
        crmPrisma, { create: jest.fn(async () => ({ id: "c", status: "DIALING" })) } as never, { resolveCustomer: jest.fn(async () => ({ id: "cu" })) } as never,
        { isBlocked: jest.fn(async () => false) } as never, { canReceiveCalls: jest.fn(async () => true) } as never,
        { tryAcquire: jest.fn(async () => async () => undefined) } as never, {} as never, {} as never, {} as never, creds as never,
      );
      const body: any = { idempotencyKey: "k", externalLeadId: "l", to: "+14165550123", lead: { name: "P", timezone: "UTC" }, agentId: "agent-1", context: {} };
      const noon = new Date("2026-12-09T12:00:00Z");
      await crm.startCall({ organizationId: "org-1", clientId: "client" }, body, noon);
      expect(crmPrisma.phoneNumber.findFirst.mock.calls[0][0].where.twilioAccountSid).toBe(OWN_SID);

      creds.assertUsable.mockRejectedValue(new TwilioAccountProblemError("The Twilio account is not active."));
      await expect(crm.startCall({ organizationId: "org-1", clientId: "client" }, { ...body, idempotencyKey: "k2" }, noon)).rejects.toMatchObject({ code: "TWILIO_ACCOUNT_PROBLEM", status: 422 });
    });
  });
});
