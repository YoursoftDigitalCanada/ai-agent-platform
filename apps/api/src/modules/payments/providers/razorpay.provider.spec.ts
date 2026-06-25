import { NotImplementedException } from "@nestjs/common";
import { createHmac } from "node:crypto";
import { RazorpayProvider } from "./razorpay.provider";

describe("RazorpayProvider skeleton", () => {
  it("reports configuration state without exposing secrets", async () => {
    const provider = new RazorpayProvider({
      get: jest.fn((key: string) => {
        if (key === "razorpay.keyId") return "rzp_test";
        if (key === "razorpay.keySecret") return "secret";
        if (key === "razorpay.webhookSecret") return "whsec";
        return undefined;
      }),
    } as never);

    await expect(provider.health()).resolves.toMatchObject({
      provider: "RAZORPAY",
      configured: true,
      healthy: false,
      status: "NOT_IMPLEMENTED",
    });
  });

  it("verifies webhook signatures into normalized events", () => {
    const secret = "whsec";
    const provider = new RazorpayProvider({
      get: jest.fn((key: string) => (key === "razorpay.webhookSecret" ? secret : undefined)),
    } as never);
    const payload = Buffer.from(JSON.stringify({ event: "subscription.activated", id: "evt_1" }));
    const signature = createHmac("sha256", secret).update(payload).digest("hex");

    expect(provider.verifyWebhook(payload, signature)).toMatchObject({
      id: "evt_1",
      type: "subscription.activated",
      provider: "RAZORPAY",
    });
  });

  it("keeps payment operations disabled until full integration", () => {
    const provider = new RazorpayProvider({ get: jest.fn() } as never);

    expect(() => provider.createCheckoutSession()).toThrow(NotImplementedException);
  });
});
