import type Stripe from "stripe";
import { BadRequestException } from "@nestjs/common";
import { SubscriptionService } from "./subscription.service";

describe("SubscriptionService", () => {
  const billing = {
    reserveEvent: jest.fn(),
    findCustomerByProviderId: jest.fn(),
    findSubscriptionByProviderId: jest.fn(),
    processReservedEvent: jest.fn(),
    upsertSubscription: jest.fn(),
    updateOrganizationPlan: jest.fn(),
    auditInTransaction: jest.fn(),
    findEvent: jest.fn(),
  };
  const config = { get: jest.fn() };
  const provider = { retrieveSubscription: jest.fn() };
  const service = new SubscriptionService(billing as never, config as never, provider as never);

  beforeEach(() => {
    jest.clearAllMocks();
    config.get.mockImplementation((key: string) => {
      if (key === "stripe.prices.PHONE_NUMBER") return "price_phone";
      if (key === "stripe.prices") {
        return {
          STARTER: "price_starter",
          PRO: "price_pro",
          AGENCY: "price_agency",
          PHONE_NUMBER: "price_phone",
        };
      }
      return undefined;
    });
    billing.reserveEvent.mockResolvedValue({ processed: false });
    billing.findCustomerByProviderId.mockResolvedValue({ id: "bc-1", organizationId: "org-1" });
    billing.findSubscriptionByProviderId.mockResolvedValue(null);
    billing.upsertSubscription.mockResolvedValue({ id: "local-sub" });
    billing.processReservedEvent.mockImplementation(async (_id, handler) => {
      await handler({}, { id: "local-event", organizationId: "org-1", processed: false });
      return { duplicate: false };
    });
  });

  it("atomically upgrades the organization plan from a verified subscription event", async () => {
    await service.processVerifiedEvent(subscriptionEvent("evt_up", "active", "price_pro"), "org-1");
    expect(billing.upsertSubscription).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ plan: "PRO", status: "ACTIVE" }),
    );
    expect(billing.updateOrganizationPlan).toHaveBeenCalledWith({}, "org-1", "PRO");
  });

  it("downgrades to FREE only when the verified subscription is no longer active", async () => {
    await service.processVerifiedEvent(
      subscriptionEvent("evt_cancel", "canceled", "price_pro"),
      "org-1",
    );
    expect(billing.updateOrganizationPlan).toHaveBeenCalledWith({}, "org-1", "FREE");
  });

  it("does not process the state mutation when the event is already complete", async () => {
    billing.processReservedEvent.mockResolvedValue({ duplicate: true });
    await expect(
      service.processVerifiedEvent(
        subscriptionEvent("evt_duplicate", "active", "price_pro"),
        "org-1",
      ),
    ).resolves.toEqual({ duplicate: true });
    expect(billing.upsertSubscription).not.toHaveBeenCalled();
  });

  it("rejects a Stripe customer mapped to a different tenant", async () => {
    billing.findCustomerByProviderId.mockResolvedValue({ id: "bc-2", organizationId: "org-2" });
    await expect(
      service.processVerifiedEvent(
        subscriptionEvent("evt_cross_tenant", "active", "price_pro"),
        "org-1",
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(billing.upsertSubscription).not.toHaveBeenCalled();
  });

  it("uses the base plan item when a phone-number add-on is first in the Stripe payload", async () => {
    const event = subscriptionEvent("evt_addon", "active", "price_pro");
    const subscription = event.data.object as Stripe.Subscription;
    subscription.items.data.unshift({
      price: { id: "price_phone" },
      current_period_start: 1_781_000_000,
      current_period_end: 1_783_592_000,
    } as unknown as Stripe.SubscriptionItem);

    await service.processVerifiedEvent(event, "org-1");

    expect(billing.upsertSubscription).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ plan: "PRO", providerPriceId: "price_pro" }),
    );
  });
});

function subscriptionEvent(id: string, status: string, priceId: string) {
  return {
    id,
    type: "customer.subscription.updated",
    data: {
      object: {
        id: "sub_1",
        customer: "cus_1",
        status,
        items: {
          data: [
            {
              price: { id: priceId },
              current_period_start: 1_781_000_000,
              current_period_end: 1_783_592_000,
            },
          ],
        },
        metadata: {},
        cancel_at_period_end: false,
        trial_end: null,
        collection_method: "charge_automatically",
        latest_invoice: "in_1",
      },
    },
  } as unknown as Stripe.Event;
}
