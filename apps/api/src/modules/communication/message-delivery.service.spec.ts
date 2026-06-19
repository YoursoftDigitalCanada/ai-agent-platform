import { MessageDeliveryService } from "./message-delivery.service";

describe("MessageDeliveryService", () => {
  it("maps the provider SID and delivery state after Twilio accepts a queued message", async () => {
    const messages = {
      findScoped: jest.fn().mockResolvedValue({
        id: "message-1",
        status: "QUEUED",
        phone: "+14165550100",
        body: "Hello",
      }),
      sendingNumber: jest.fn().mockResolvedValue({ phoneNumber: "+14165550999" }),
      markSending: jest.fn(),
      markSent: jest.fn().mockResolvedValue({ id: "message-1", status: "SENT" }),
      markFailed: jest.fn(),
      audit: jest.fn(),
    };
    const provider = {
      send: jest.fn().mockResolvedValue({ provider: "TWILIO", providerMessageId: "SM123" }),
    };
    const service = new MessageDeliveryService(
      messages as never,
      { getOrThrow: jest.fn().mockReturnValue("https://agent.example.com") } as never,
      provider as never,
    );

    await service.deliver("org-1", "message-1");

    expect(provider.send).toHaveBeenCalledWith(
      expect.objectContaining({ to: "+14165550100", from: "+14165550999" }),
    );
    expect(messages.markSent).toHaveBeenCalledWith("org-1", "message-1", "SM123");
  });
});
