import { BadRequestException, Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type Stripe from "stripe";
import type {
  PlanType,
  Prisma,
  SubscriptionStatus,
} from "../../../generated/prisma";
import type { BillingProvider } from "./billing.provider";
import { BILLING_PROVIDER } from "./billing.provider";
import { BillingRepository } from "./billing.repository";
import { Inject } from "@nestjs/common";

const SUPPORTED_EVENTS = new Set([
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.payment_succeeded",
  "invoice.payment_failed",
]);

@Injectable()
export class SubscriptionService {
  constructor(
    private readonly billing: BillingRepository,
    private readonly config: ConfigService,
    @Inject(BILLING_PROVIDER) private readonly provider: BillingProvider,
  ) {}

  supports(eventType: string) {
    return SUPPORTED_EVENTS.has(eventType);
  }

  async processVerifiedEvent(event: Stripe.Event, organizationId: string) {
    const reserved = await this.billing.reserveEvent({
      organizationId,
      eventId: event.id,
      eventType: event.type,
      payload: event as unknown as Prisma.InputJsonValue,
    });
    if (reserved.processed) return { duplicate: true };

    const stripeSubscription = await this.subscriptionForEvent(event);
    const customerId = stripeSubscription
      ? stripeId(stripeSubscription.customer)
      : customerIdForEvent(event);
    const customer = customerId
      ? await this.billing.findCustomerByProviderId(customerId)
      : undefined;
    if (customer && customer.organizationId !== organizationId) {
      throw new BadRequestException("Stripe customer does not belong to this organization.");
    }

    return this.billing.processReservedEvent(event.id, async (tx, storedEvent) => {
      if (storedEvent.organizationId !== organizationId) {
        throw new BadRequestException("Billing event tenant mismatch.");
      }
      if (stripeSubscription) {
        if (!customer) throw new BadRequestException("Stripe billing customer is unknown.");
        const normalized = this.normalizeSubscription(stripeSubscription);
        const subscription = await this.billing.upsertSubscription(tx, {
          organizationId,
          billingCustomerId: customer.id,
          ...normalized,
        });
        const effectivePlan: PlanType = ["ACTIVE", "TRIALING"].includes(normalized.status)
          ? normalized.plan
          : "FREE";
        await this.billing.updateOrganizationPlan(tx, organizationId, effectivePlan);
        await this.billing.auditInTransaction(tx, {
          organizationId,
          action: auditAction(event.type),
          entityType: "Subscription",
          entityId: subscription.id,
          metadata: {
            provider: "STRIPE",
            plan: normalized.plan,
            status: normalized.status,
            eventId: event.id,
          },
        });
        return;
      }
      await this.billing.auditInTransaction(tx, {
        organizationId,
        action: auditAction(event.type),
        entityType: "BillingEvent",
        entityId: storedEvent.id,
        metadata: { provider: "STRIPE", eventId: event.id },
      });
    });
  }

  async retryStoredEvent(eventId: string) {
    const event = await this.billing.findEvent(eventId);
    if (!event || event.processed) return { duplicate: true };
    return this.processVerifiedEvent(
      event.payload as unknown as Stripe.Event,
      event.organizationId,
    );
  }

  private async subscriptionForEvent(event: Stripe.Event) {
    if (event.type.startsWith("customer.subscription.")) {
      return event.data.object as Stripe.Subscription;
    }
    const subscriptionId = subscriptionIdForEvent(event);
    return subscriptionId ? this.provider.retrieveSubscription(subscriptionId) : undefined;
  }

  private normalizeSubscription(subscription: Stripe.Subscription) {
    const priceId = subscription.items.data[0]?.price.id;
    if (!priceId) throw new BadRequestException("Stripe subscription has no price.");
    const period = subscriptionPeriod(subscription);
    return {
      providerSubscriptionId: subscription.id,
      providerPriceId: priceId,
      plan: this.planForPrice(priceId, subscription.metadata.plan),
      status: normalizeStatus(subscription.status),
      currentPeriodStart: new Date(period.start * 1000),
      currentPeriodEnd: new Date(period.end * 1000),
      cancelAtPeriodEnd: subscription.cancel_at_period_end,
      trialEndsAt: subscription.trial_end
        ? new Date(subscription.trial_end * 1000)
        : undefined,
      metadata: {
        collectionMethod: subscription.collection_method,
        latestInvoiceId: stripeId(subscription.latest_invoice),
      } satisfies Prisma.InputJsonValue,
    };
  }

  private planForPrice(priceId: string, metadataPlan?: string): PlanType {
    const prices = this.config.get<Record<string, string>>("stripe.prices") ?? {};
    const configured = Object.entries(prices).find(([, value]) => value === priceId)?.[0];
    const candidate = configured || metadataPlan;
    if (candidate === "STARTER" || candidate === "PRO" || candidate === "AGENCY") {
      return candidate;
    }
    throw new BadRequestException("Stripe price is not mapped to a billing plan.");
  }
}

function normalizeStatus(status: string): SubscriptionStatus {
  switch (status) {
    case "trialing":
      return "TRIALING";
    case "active":
      return "ACTIVE";
    case "past_due":
    case "paused":
      return "PAST_DUE";
    case "unpaid":
      return "UNPAID";
    case "incomplete":
      return "INCOMPLETE";
    case "canceled":
    case "incomplete_expired":
      return "CANCELED";
    default:
      return "INCOMPLETE";
  }
}

function subscriptionPeriod(subscription: Stripe.Subscription) {
  const current = subscription as Stripe.Subscription & {
    current_period_start?: number;
    current_period_end?: number;
  };
  const item = subscription.items.data[0] as Stripe.SubscriptionItem & {
    current_period_start?: number;
    current_period_end?: number;
  };
  const start = current.current_period_start ?? item.current_period_start;
  const end = current.current_period_end ?? item.current_period_end;
  if (!start || !end) throw new BadRequestException("Stripe subscription period is unavailable.");
  return { start, end };
}

function customerIdForEvent(event: Stripe.Event) {
  const object = event.data.object as { customer?: string | { id: string } | null };
  return stripeId(object.customer);
}

function subscriptionIdForEvent(event: Stripe.Event) {
  const object = event.data.object as {
    subscription?: string | { id: string } | null;
    parent?: { subscription_details?: { subscription?: string | { id: string } | null } };
  };
  return stripeId(object.subscription) ?? stripeId(object.parent?.subscription_details?.subscription);
}

function stripeId(value: string | { id: string } | null | undefined) {
  if (typeof value === "string") return value;
  return value?.id;
}

function auditAction(eventType: string) {
  const actions: Record<string, string> = {
    "checkout.session.completed": "billing.checkout_completed",
    "customer.subscription.created": "billing.subscription_created",
    "customer.subscription.updated": "billing.subscription_updated",
    "customer.subscription.deleted": "billing.subscription_cancelled",
    "invoice.payment_succeeded": "billing.payment_succeeded",
    "invoice.payment_failed": "billing.payment_failed",
  };
  return actions[eventType] ?? "billing.event_processed";
}
