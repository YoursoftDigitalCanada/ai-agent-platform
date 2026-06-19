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
  cancelSubscription(providerSubscriptionId: string): Promise<Stripe.Subscription>;
  resumeSubscription(providerSubscriptionId: string): Promise<Stripe.Subscription>;
  retrieveSubscription(providerSubscriptionId: string): Promise<Stripe.Subscription>;
  constructWebhookEvent(payload: Buffer, signature: string): Stripe.Event;
}
