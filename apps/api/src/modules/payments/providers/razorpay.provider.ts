import { Injectable, NotImplementedException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  PaymentProvider,
  PaymentProviderHealthResult,
  WebhookEvent,
} from "./payment-provider.interface";

@Injectable()
export class RazorpayProvider implements PaymentProvider {
  readonly name = "RAZORPAY" as const;

  constructor(private readonly config: ConfigService) {}

  isConfigured() {
    return Boolean(
      this.config.get<string>("razorpay.keyId") &&
        this.config.get<string>("razorpay.keySecret") &&
        this.config.get<string>("razorpay.webhookSecret"),
    );
  }

  createCustomer(): never {
    throw this.notImplemented();
  }

  updateCustomer(): never {
    throw this.notImplemented();
  }

  deleteCustomer(): never {
    throw this.notImplemented();
  }

  createCheckoutSession(): never {
    throw this.notImplemented();
  }

  createSubscription(): never {
    throw this.notImplemented();
  }

  updateSubscription(): never {
    throw this.notImplemented();
  }

  cancelSubscription(): never {
    throw this.notImplemented();
  }

  resumeSubscription(): never {
    throw this.notImplemented();
  }

  pauseSubscription(): never {
    throw this.notImplemented();
  }

  getSubscription(): never {
    throw this.notImplemented();
  }

  syncSubscriptionAddon(): never {
    throw this.notImplemented();
  }

  createPayment(): never {
    throw this.notImplemented();
  }

  refundPayment(): never {
    throw this.notImplemented();
  }

  createInvoice(): never {
    throw this.notImplemented();
  }

  getInvoice(): never {
    throw this.notImplemented();
  }

  listInvoices(): never {
    throw this.notImplemented();
  }

  verifyWebhook(payload: Buffer, signature: string): WebhookEvent {
    const secret = this.config.get<string>("razorpay.webhookSecret");
    if (!secret) throw this.notImplemented("Razorpay webhooks are not configured.");
    const expected = createHmac("sha256", secret).update(payload).digest("hex");
    if (!safeEqual(signature, expected)) {
      throw this.notImplemented("Invalid Razorpay webhook signature.");
    }
    const parsed = JSON.parse(payload.toString("utf8")) as Record<string, unknown>;
    return {
      id: String(parsed.id ?? parsed.event ?? `razorpay_${Date.now()}`),
      type: String(parsed.event ?? "razorpay.event"),
      provider: this.name,
      created: typeof parsed.created_at === "number" ? parsed.created_at : null,
      payload: parsed,
    };
  }

  getCustomerPortal(): never {
    throw this.notImplemented();
  }

  getPaymentMethod(): never {
    throw this.notImplemented();
  }

  attachPaymentMethod(): never {
    throw this.notImplemented();
  }

  detachPaymentMethod(): never {
    throw this.notImplemented();
  }

  createSetupIntent(): never {
    throw this.notImplemented();
  }

  async health(): Promise<PaymentProviderHealthResult> {
    return {
      provider: this.name,
      configured: this.isConfigured(),
      healthy: false,
      latencyMs: 0,
      status: this.isConfigured() ? "NOT_IMPLEMENTED" : "NOT_CONFIGURED",
    };
  }

  private notImplemented(message = "Razorpay payment provider is not implemented yet.") {
    return new NotImplementedException(message);
  }
}

function safeEqual(left: string, right: string) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}
