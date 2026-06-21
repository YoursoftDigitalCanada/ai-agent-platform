import { BadRequestException, Injectable, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type Stripe from "stripe";
import { createHash } from "node:crypto";
import type { PlanType, Prisma, SubscriptionStatus } from "../../../generated/prisma";
import type { BillingProvider } from "./billing.provider";
import { BILLING_PROVIDER } from "./billing.provider";
import { BillingRepository } from "./billing.repository";
import { FeatureGateService } from "./feature-gate.service";
import { Inject } from "@nestjs/common";
import { AnalyticsService } from "../analytics/analytics.service";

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
    @Optional() private readonly gates?: FeatureGateService,
    @Optional() private readonly analytics?: AnalyticsService,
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

    const previous = stripeSubscription
      ? await this.billing.findSubscriptionByProviderId(stripeSubscription.id)
      : null;
    const result = await this.billing.processReservedEvent(event.id, async (tx, storedEvent) => {
      if (storedEvent.organizationId !== organizationId) {
        throw new BadRequestException("Billing event tenant mismatch.");
      }
      if (stripeSubscription) {
        if (!customer) throw new BadRequestException("Stripe billing customer is unknown.");
        const previousEventCreated = jsonNumber(previous?.metadata, "lastStripeEventCreated");
        if (event.created && previousEventCreated && event.created < previousEventCreated) {
          await this.billing.auditInTransaction(tx, {
            organizationId,
            action: "billing.stale_event_ignored",
            entityType: "Subscription",
            entityId: previous?.id,
            metadata: { eventId: event.id, eventCreated: event.created, previousEventCreated },
          });
          return;
        }
        const normalized = this.normalizeSubscription(stripeSubscription, event.created);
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
        if (previous && previous.plan !== normalized.plan) {
          await this.billing.auditInTransaction(tx, {
            organizationId,
            action:
              planRank(normalized.plan) > planRank(previous.plan)
                ? "billing.plan_upgraded"
                : "billing.plan_downgraded",
            entityType: "Subscription",
            entityId: subscription.id,
            metadata: { from: previous.plan, to: normalized.plan, eventId: event.id },
          });
        }
        if (!previous?.pausedAt && normalized.pausedAt) {
          await this.billing.auditInTransaction(tx, {
            organizationId,
            action: "billing.subscription_paused",
            entityType: "Subscription",
            entityId: subscription.id,
            metadata: { resumesAt: normalized.pauseResumesAt ?? null, eventId: event.id },
          });
        } else if (previous?.pausedAt && !normalized.pausedAt) {
          await this.billing.auditInTransaction(tx, {
            organizationId,
            action: "billing.subscription_resumed",
            entityType: "Subscription",
            entityId: subscription.id,
            metadata: { eventId: event.id },
          });
        }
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
    await this.gates?.invalidate(organizationId);
    if (event.type === "invoice.payment_succeeded") {
      const invoice = event.data.object as { amount_paid?: number };
      await this.analytics?.record({
        organizationId,
        eventType: "BILLING_PAYMENT",
        idempotencyKey: `billing:payment:${event.id}`,
        metadata: { revenue: (invoice.amount_paid ?? 0) / 100 },
      });
    } else if (event.type.startsWith("customer.subscription.")) {
      await this.analytics?.record({
        organizationId,
        eventType: "SUBSCRIPTION_UPDATED",
        idempotencyKey: `billing:subscription:${event.id}`,
        metadata: {
          plan: stripeSubscription
            ? this.normalizeSubscription(stripeSubscription, event.created).plan
            : undefined,
        },
      });
    }
    return result;
  }

  async retryStoredEvent(eventId: string) {
    const event = await this.billing.findEvent(eventId);
    if (!event || event.processed) return { duplicate: true };
    return this.processVerifiedEvent(
      event.payload as unknown as Stripe.Event,
      event.organizationId,
    );
  }

  async reconcileAll() {
    const candidates = await this.billing.subscriptionsForSync();
    for (const candidate of candidates) {
      const subscription = await this.provider.retrieveSubscription(
        candidate.providerSubscriptionId,
      );
      const priceId = subscription.items.data[0]?.price.id ?? "unknown";
      const fingerprint = createHash("sha256")
        .update(
          [
            subscription.id,
            subscription.status,
            priceId,
            String(subscription.cancel_at_period_end),
            String(subscription.pause_collection?.resumes_at ?? ""),
          ].join(":"),
        )
        .digest("hex")
        .slice(0, 32);
      const event = {
        id: `sync_${fingerprint}`,
        type: "customer.subscription.updated",
        created: Math.floor(Date.now() / 1_000),
        data: { object: subscription },
      } as Stripe.Event;
      await this.processVerifiedEvent(event, candidate.organizationId);
    }
    return { checked: candidates.length };
  }

  private async subscriptionForEvent(event: Stripe.Event) {
    if (event.type.startsWith("customer.subscription.")) {
      return event.data.object as Stripe.Subscription;
    }
    const subscriptionId = subscriptionIdForEvent(event);
    return subscriptionId ? this.provider.retrieveSubscription(subscriptionId) : undefined;
  }

  private normalizeSubscription(subscription: Stripe.Subscription, eventCreated?: number) {
    const configuredPrices = Object.values(
      this.config.get<Record<string, string>>("stripe.prices") ?? {},
    ).filter(Boolean);
    const baseItem = subscription.items.data.find((item) =>
      configuredPrices
        .filter((price) => price !== this.config.get<string>("stripe.prices.PHONE_NUMBER"))
        .includes(item.price.id),
    );
    const priceId = baseItem?.price.id;
    if (!priceId) throw new BadRequestException("Stripe subscription has no price.");
    const period = subscriptionPeriod(subscription, baseItem);
    return {
      providerSubscriptionId: subscription.id,
      providerPriceId: priceId,
      plan: this.planForPrice(priceId, subscription.metadata.plan),
      status: normalizeStatus(subscription.status),
      currentPeriodStart: new Date(period.start * 1000),
      currentPeriodEnd: new Date(period.end * 1000),
      cancelAtPeriodEnd: subscription.cancel_at_period_end,
      cancelledAt: subscription.canceled_at ? new Date(subscription.canceled_at * 1000) : null,
      pausedAt: subscription.pause_collection ? new Date() : null,
      pauseResumesAt: subscription.pause_collection?.resumes_at
        ? new Date(subscription.pause_collection.resumes_at * 1000)
        : null,
      trialEndsAt: subscription.trial_end ? new Date(subscription.trial_end * 1000) : undefined,
      metadata: {
        collectionMethod: subscription.collection_method,
        latestInvoiceId: stripeId(subscription.latest_invoice),
        lastStripeEventCreated: eventCreated ?? null,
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
      return "CANCELED";
    case "incomplete_expired":
      return "EXPIRED";
    default:
      return "INCOMPLETE";
  }
}

function planRank(plan: PlanType) {
  return { FREE: 0, STARTER: 1, PRO: 2, AGENCY: 3 }[plan];
}

function jsonNumber(value: Prisma.JsonValue | undefined, key: string) {
  if (!value || Array.isArray(value) || typeof value !== "object") return undefined;
  const candidate = value[key];
  return typeof candidate === "number" ? candidate : undefined;
}

function subscriptionPeriod(subscription: Stripe.Subscription, baseItem?: Stripe.SubscriptionItem) {
  const current = subscription as Stripe.Subscription & {
    current_period_start?: number;
    current_period_end?: number;
  };
  const item = (baseItem ?? subscription.items.data[0]) as Stripe.SubscriptionItem & {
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
  return (
    stripeId(object.subscription) ?? stripeId(object.parent?.subscription_details?.subscription)
  );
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
