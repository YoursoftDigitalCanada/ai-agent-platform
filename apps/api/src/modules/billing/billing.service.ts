import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { PlanType } from "../../../generated/prisma";
import type { TenantContext } from "../tenant/tenant.service";
import { BILLING_PROVIDER, type BillingProvider } from "./billing.provider";
import { BillingQueueService } from "./billing-queue.service";
import { BillingRepository } from "./billing.repository";
import { FeatureGateService, PLAN_LIMITS } from "./feature-gate.service";

@Injectable()
export class BillingService {
  constructor(
    private readonly config: ConfigService,
    private readonly billing: BillingRepository,
    private readonly gates: FeatureGateService,
    private readonly queue: BillingQueueService,
    @Inject(BILLING_PROVIDER) private readonly provider: BillingProvider,
  ) {}

  isConfigured() {
    return this.provider.isConfigured();
  }

  capabilities() {
    return {
      provider: this.provider.providerName,
      configured: this.isConfigured(),
      checkout: true,
      portal: true,
      webhookAuthoritative: true,
    };
  }

  async checkout(context: TenantContext, plan: Exclude<PlanType, "FREE">) {
    this.assertCanManage(context);
    if (!this.isConfigured()) throw new BadRequestException("Stripe billing is not configured.");
    const priceId = this.priceForPlan(plan);
    let customer = await this.billing.findCustomer(context.organizationId);
    if (!customer) {
      const created = await this.provider.createCustomer({
        organizationId: context.organizationId,
        email: context.email,
      });
      customer = await this.billing.upsertCustomer({
        organizationId: context.organizationId,
        providerCustomerId: created.id,
        email: created.email,
      });
    }
    const appUrl = this.config.getOrThrow<string>("api.appUrl").replace(/\/$/, "");
    const session = await this.provider.createCheckoutSession({
      organizationId: context.organizationId,
      customerId: customer.providerCustomerId,
      priceId,
      plan,
      successUrl: `${appUrl}/billing?checkout=complete`,
      cancelUrl: `${appUrl}/billing?checkout=cancelled`,
    });
    await this.billing.createAudit({
      organizationId: context.organizationId,
      actorUserId: context.userId,
      action: "billing.checkout_started",
      entityType: "BillingCustomer",
      entityId: customer.id,
      metadata: { provider: "STRIPE", plan, checkoutSessionId: session.id },
    });
    return { checkoutUrl: session.url };
  }

  async portal(context: TenantContext) {
    this.assertCanManage(context);
    const customer = await this.billing.findCustomer(context.organizationId);
    if (!customer) throw new NotFoundException("Billing customer not found.");
    const returnUrl = `${this.config.getOrThrow<string>("api.appUrl").replace(/\/$/, "")}/billing`;
    const session = await this.provider.createPortalSession({
      customerId: customer.providerCustomerId,
      returnUrl,
    });
    return { portalUrl: session.url };
  }

  async subscription(context: TenantContext) {
    const subscription = await this.billing.currentSubscription(context.organizationId);
    const active = subscription && ["ACTIVE", "TRIALING"].includes(subscription.status);
    const plan: PlanType = active ? subscription.plan : "FREE";
    const periodStart = active ? subscription.currentPeriodStart : startOfMonth();
    return {
      provider: "STRIPE" as const,
      plan,
      status: subscription?.status ?? null,
      currentPeriodStart: periodStart,
      currentPeriodEnd: active ? subscription.currentPeriodEnd : endOfMonth(),
      cancelAtPeriodEnd: subscription?.cancelAtPeriodEnd ?? false,
      trialEndsAt: subscription?.trialEndsAt ?? null,
      usage: await this.gates.usage(context.organizationId, plan, periodStart),
    };
  }

  plans() {
    const prices = this.config.get<Record<string, string>>("stripe.prices") ?? {};
    return (["FREE", "STARTER", "PRO", "AGENCY"] as PlanType[]).map((plan) => ({
      plan,
      limits: PLAN_LIMITS[plan],
      checkoutAvailable: plan !== "FREE" && Boolean(prices[plan]),
    }));
  }

  async cancel(context: TenantContext) {
    this.assertCanManage(context);
    const subscription = await this.requireSubscription(context.organizationId);
    await this.provider.cancelSubscription(subscription.providerSubscriptionId);
    await this.billing.createAudit({
      organizationId: context.organizationId,
      actorUserId: context.userId,
      action: "billing.cancellation_requested",
      entityType: "Subscription",
      entityId: subscription.id,
    });
    return { accepted: true, pendingWebhook: true };
  }

  async resume(context: TenantContext) {
    this.assertCanManage(context);
    const subscription = await this.requireSubscription(context.organizationId);
    await this.provider.resumeSubscription(subscription.providerSubscriptionId);
    await this.billing.createAudit({
      organizationId: context.organizationId,
      actorUserId: context.userId,
      action: "billing.resume_requested",
      entityType: "Subscription",
      entityId: subscription.id,
    });
    return { accepted: true, pendingWebhook: true };
  }

  monitoring() {
    return this.queue.depth();
  }

  private priceForPlan(plan: Exclude<PlanType, "FREE">) {
    const price = this.config.get<string>(`stripe.prices.${plan}`);
    if (!price) throw new BadRequestException(`${plan} pricing is not configured.`);
    return price;
  }

  private async requireSubscription(organizationId: string) {
    const subscription = await this.billing.currentSubscription(organizationId);
    if (!subscription) throw new NotFoundException("Subscription not found.");
    return subscription;
  }

  private assertCanManage(context: TenantContext) {
    if (context.role !== "OWNER" && context.role !== "ADMIN") {
      throw new ForbiddenException("Billing can only be managed by organization administrators.");
    }
  }
}

function startOfMonth() {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

function endOfMonth() {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}
