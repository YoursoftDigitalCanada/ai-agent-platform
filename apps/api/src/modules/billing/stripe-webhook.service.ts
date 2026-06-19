import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
} from "@nestjs/common";
import type Stripe from "stripe";
import { BILLING_PROVIDER, type BillingProvider } from "./billing.provider";
import { BillingQueueService } from "./billing-queue.service";
import { BillingRepository } from "./billing.repository";
import { SubscriptionService } from "./subscription.service";

@Injectable()
export class StripeWebhookService {
  private readonly logger = new Logger(StripeWebhookService.name);
  private readonly counters = { received: 0, processed: 0, duplicate: 0, failed: 0 };

  constructor(
    @Inject(BILLING_PROVIDER) private readonly provider: BillingProvider,
    private readonly billing: BillingRepository,
    private readonly subscriptions: SubscriptionService,
    private readonly queue: BillingQueueService,
  ) {}

  async handle(payload: Buffer, signature?: string) {
    this.counters.received += 1;
    if (!signature) throw new ForbiddenException("Stripe signature is required.");
    let event: Stripe.Event;
    try {
      event = this.provider.constructWebhookEvent(payload, signature);
    } catch {
      this.counters.failed += 1;
      throw new ForbiddenException("Invalid Stripe signature.");
    }
    if (!this.subscriptions.supports(event.type)) {
      return { received: true, ignored: true };
    }
    const organizationId = await this.resolveOrganization(event);
    try {
      const result = await this.subscriptions.processVerifiedEvent(event, organizationId);
      if (result.duplicate) this.counters.duplicate += 1;
      else this.counters.processed += 1;
      return { received: true, duplicate: result.duplicate };
    } catch (error) {
      this.counters.failed += 1;
      await this.queue.enqueue("RetryFailedWebhooks", event.id, 5_000).catch(() => undefined);
      this.logger.warn(`Verified Stripe ${event.type} event could not be processed.`);
      throw error;
    }
  }

  metrics() {
    return { ...this.counters };
  }

  private async resolveOrganization(event: Stripe.Event) {
    const object = event.data.object as {
      customer?: string | { id: string } | null;
      subscription?: string | { id: string } | null;
      parent?: { subscription_details?: { subscription?: string | { id: string } | null } };
    };
    const customerId = stripeId(object.customer);
    if (customerId) {
      const customer = await this.billing.findCustomerByProviderId(customerId);
      if (customer) return customer.organizationId;
    }
    const subscriptionId =
      stripeId(object.subscription) ??
      stripeId(object.parent?.subscription_details?.subscription) ??
      (event.type.startsWith("customer.subscription.")
        ? (event.data.object as Stripe.Subscription).id
        : undefined);
    if (subscriptionId) {
      const subscription = await this.billing.findSubscriptionByProviderId(subscriptionId);
      if (subscription) return subscription.organizationId;
    }
    throw new BadRequestException("Stripe event is not linked to a billing tenant.");
  }
}

function stripeId(value: string | { id: string } | null | undefined) {
  return typeof value === "string" ? value : value?.id;
}
