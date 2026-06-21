import type Stripe from "stripe";
import type { PlanType } from "../../../generated/prisma";

export const BILLING_PROVIDER = Symbol("BILLING_PROVIDER");

export interface BillingProvider {
  readonly providerName: "STRIPE";
  isConfigured(): boolean;
  createCustomer(input: {
    organizationId: string;
    email: string;
    name?: string;
  }): Promise<{ id: string; email: string }>;
  createCheckoutSession(input: {
    organizationId: string;
    customerId: string;
    priceId: string;
    plan: Exclude<PlanType, "FREE">;
    successUrl: string;
    cancelUrl: string;
  }): Promise<{ id: string; url: string }>;
  createPortalSession(input: {
    customerId: string;
    returnUrl: string;
  }): Promise<{ id: string; url: string }>;
  changeSubscriptionPlan(input: {
    providerSubscriptionId: string;
    priceId: string;
    plan: Exclude<PlanType, "FREE">;
  }): Promise<Stripe.Subscription>;
  cancelSubscription(
    providerSubscriptionId: string,
    mode?: "IMMEDIATE" | "PERIOD_END",
  ): Promise<Stripe.Subscription>;
  pauseSubscription(providerSubscriptionId: string, resumesAt: Date): Promise<Stripe.Subscription>;
  resumeSubscription(providerSubscriptionId: string): Promise<Stripe.Subscription>;
  retrieveSubscription(providerSubscriptionId: string): Promise<Stripe.Subscription>;
  syncSubscriptionAddon(input: {
    providerSubscriptionId: string;
    priceId: string;
    quantity: number;
  }): Promise<{
    subscriptionItemId: string | null;
    unitAmountCents: number;
    currency: string;
  }>;
  constructWebhookEvent(payload: Buffer, signature: string): Stripe.Event;
}
