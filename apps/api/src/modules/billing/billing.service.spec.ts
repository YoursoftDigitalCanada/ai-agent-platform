import { ForbiddenException, NotFoundException } from "@nestjs/common";
import { BillingService } from "./billing.service";

describe("BillingService", () => {
  const config = {
    get: jest.fn((key: string) => {
      if (key === "stripe.prices.STARTER") return "price_starter";
      if (key === "stripe.prices") return { STARTER: "price_starter" };
      return undefined;
    }),
    getOrThrow: jest.fn(() => "https://agent.zodo.ca"),
  };
  const billing = {
    findCustomer: jest.fn(),
    upsertCustomer: jest.fn(),
    createAudit: jest.fn(),
    currentSubscription: jest.fn(),
  };
  const gates = { usage: jest.fn() };
  const queue = { depth: jest.fn() };
  const provider = {
    providerName: "STRIPE",
    isConfigured: jest.fn(() => true),
    createCustomer: jest.fn(),
    createCheckoutSession: jest.fn(),
    createPortalSession: jest.fn(),
    cancelSubscription: jest.fn(),
    resumeSubscription: jest.fn(),
  };
  const service = new BillingService(
    config as never,
    billing as never,
    gates as never,
    queue as never,
    provider as never,
  );
  const context = {
    organizationId: "org-1",
    userId: "user-1",
    email: "owner@example.com",
    role: "OWNER" as const,
  };

  beforeEach(() => jest.clearAllMocks());

  it("creates a tenant customer and hosted checkout without changing subscription state", async () => {
    billing.findCustomer.mockResolvedValue(null);
    provider.createCustomer.mockResolvedValue({ id: "cus_1", email: context.email });
    billing.upsertCustomer.mockResolvedValue({ id: "bc-1", providerCustomerId: "cus_1" });
    provider.createCheckoutSession.mockResolvedValue({ id: "cs_1", url: "https://checkout.stripe.com/x" });

    await expect(service.checkout(context, "STARTER")).resolves.toEqual({
      checkoutUrl: "https://checkout.stripe.com/x",
    });
    expect(provider.createCheckoutSession).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: "org-1", priceId: "price_starter" }),
    );
    expect(billing.currentSubscription).not.toHaveBeenCalled();
  });

  it("creates a portal only for the scoped billing customer", async () => {
    billing.findCustomer.mockResolvedValue({ id: "bc-1", providerCustomerId: "cus_1" });
    provider.createPortalSession.mockResolvedValue({ id: "bps_1", url: "https://billing.stripe.com/x" });
    await expect(service.portal(context)).resolves.toEqual({ portalUrl: "https://billing.stripe.com/x" });
    expect(billing.findCustomer).toHaveBeenCalledWith("org-1");
  });

  it("rejects portal access when the tenant has no customer", async () => {
    billing.findCustomer.mockResolvedValue(null);
    await expect(service.portal(context)).rejects.toBeInstanceOf(NotFoundException);
  });

  it("restricts billing mutations to tenant administrators", async () => {
    await expect(service.checkout({ ...context, role: "MEMBER" }, "STARTER")).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it("does not update local cancellation state before a webhook", async () => {
    billing.currentSubscription.mockResolvedValue({ id: "sub-local", providerSubscriptionId: "sub_1" });
    await expect(service.cancel(context)).resolves.toEqual({ accepted: true, pendingWebhook: true });
    expect(provider.cancelSubscription).toHaveBeenCalledWith("sub_1");
  });
});
