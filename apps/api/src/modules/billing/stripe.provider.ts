import { Injectable, ServiceUnavailableException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import Stripe from "stripe";
import type { BillingProvider } from "./billing.provider";

@Injectable()
export class StripeProvider implements BillingProvider {
  readonly providerName = "STRIPE" as const;
  private readonly stripe?: Stripe;

  constructor(private readonly config: ConfigService) {
    const secretKey = this.config.get<string>("stripe.secretKey");
    if (secretKey) this.stripe = new Stripe(secretKey, { maxNetworkRetries: 2, timeout: 10_000 });
  }

  isConfigured() {
    return Boolean(this.stripe && this.config.get<string>("stripe.webhookSecret"));
  }

  async createCustomer(input: { organizationId: string; email: string; name?: string }) {
    const customer = await this.client.customers.create(
      {
        email: input.email,
        name: input.name,
        metadata: { organizationId: input.organizationId },
      },
      { idempotencyKey: `billing-customer-${input.organizationId}` },
    );
    return { id: customer.id, email: customer.email ?? input.email };
  }

  async createCheckoutSession(input: {
    organizationId: string;
    customerId: string;
    priceId: string;
    plan: "STARTER" | "PRO" | "AGENCY";
    successUrl: string;
    cancelUrl: string;
  }) {
    const session = await this.client.checkout.sessions.create({
      mode: "subscription",
      customer: input.customerId,
      client_reference_id: input.organizationId,
      line_items: [{ price: input.priceId, quantity: 1 }],
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
      allow_promotion_codes: true,
      metadata: { organizationId: input.organizationId, plan: input.plan },
      subscription_data: {
        metadata: { organizationId: input.organizationId, plan: input.plan },
      },
    });
    if (!session.url)
      throw new ServiceUnavailableException("Stripe did not return a checkout URL.");
    return { id: session.id, url: session.url };
  }

  async createPortalSession(input: { customerId: string; returnUrl: string }) {
    const session = await this.client.billingPortal.sessions.create({
      customer: input.customerId,
      return_url: input.returnUrl,
    });
    return { id: session.id, url: session.url };
  }

  async changeSubscriptionPlan(input: {
    providerSubscriptionId: string;
    priceId: string;
    plan: "STARTER" | "PRO" | "AGENCY";
  }) {
    const current = await this.client.subscriptions.retrieve(input.providerSubscriptionId);
    const item = current.items.data[0];
    if (!item) throw new ServiceUnavailableException("Stripe subscription has no billable item.");
    return this.client.subscriptions.update(input.providerSubscriptionId, {
      items: [{ id: item.id, price: input.priceId }],
      proration_behavior: "always_invoice",
      metadata: { ...current.metadata, plan: input.plan },
    });
  }

  cancelSubscription(
    providerSubscriptionId: string,
    mode: "IMMEDIATE" | "PERIOD_END" = "PERIOD_END",
  ) {
    if (mode === "IMMEDIATE") return this.client.subscriptions.cancel(providerSubscriptionId);
    return this.client.subscriptions.update(providerSubscriptionId, { cancel_at_period_end: true });
  }

  pauseSubscription(providerSubscriptionId: string, resumesAt: Date) {
    return this.client.subscriptions.update(providerSubscriptionId, {
      pause_collection: {
        behavior: "void",
        resumes_at: Math.floor(resumesAt.getTime() / 1_000),
      },
    });
  }

  resumeSubscription(providerSubscriptionId: string) {
    return this.client.subscriptions.update(providerSubscriptionId, {
      cancel_at_period_end: false,
      pause_collection: "",
    });
  }

  retrieveSubscription(providerSubscriptionId: string) {
    return this.client.subscriptions.retrieve(providerSubscriptionId);
  }

  async syncSubscriptionAddon(input: {
    providerSubscriptionId: string;
    priceId: string;
    quantity: number;
  }) {
    const subscription = await this.client.subscriptions.retrieve(input.providerSubscriptionId, {
      expand: ["items.data.price"],
    });
    const existing = subscription.items.data.find((item) => item.price.id === input.priceId);
    const price = existing?.price ?? (await this.client.prices.retrieve(input.priceId));
    if (price.unit_amount === null) {
      throw new ServiceUnavailableException("Stripe phone-number price has no unit amount.");
    }
    if (input.quantity <= 0) {
      if (existing) {
        await this.client.subscriptionItems.del(existing.id, {
          proration_behavior: "always_invoice",
        });
      }
      return {
        subscriptionItemId: null,
        unitAmountCents: price.unit_amount,
        currency: price.currency.toUpperCase(),
      };
    }
    if (existing) {
      const item = await this.client.subscriptionItems.update(existing.id, {
        quantity: input.quantity,
        proration_behavior: "always_invoice",
      });
      return {
        subscriptionItemId: item.id,
        unitAmountCents: price.unit_amount,
        currency: price.currency.toUpperCase(),
      };
    }
    const item = await this.client.subscriptionItems.create({
      subscription: input.providerSubscriptionId,
      price: input.priceId,
      quantity: input.quantity,
      proration_behavior: "always_invoice",
    });
    return {
      subscriptionItemId: item.id,
      unitAmountCents: price.unit_amount,
      currency: price.currency.toUpperCase(),
    };
  }

  constructWebhookEvent(payload: Buffer, signature: string) {
    const secret = this.config.get<string>("stripe.webhookSecret");
    if (!secret) throw new ServiceUnavailableException("Stripe webhooks are not configured.");
    const tolerance = this.config.get<number>("stripe.webhookToleranceSeconds") ?? 300;
    return this.client.webhooks.constructEvent(payload, signature, secret, tolerance);
  }

  private get client() {
    if (!this.stripe) throw new ServiceUnavailableException("Stripe billing is not configured.");
    return this.stripe;
  }
}
