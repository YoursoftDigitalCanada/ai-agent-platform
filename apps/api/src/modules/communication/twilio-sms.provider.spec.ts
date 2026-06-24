import { TwilioSMSProvider } from "./twilio-sms.provider";

describe("TwilioSMSProvider", () => {
  it("routes SMS through the platform telephony provider", async () => {
    const sendSms = jest.fn().mockResolvedValue({
      provider: "TWILIO",
      providerMessageId: "SM123",
      status: "queued",
    });
    const provider = new TwilioSMSProvider({
      resolve: jest.fn(() => ({ sendSms })),
    } as never);

    const input = {
      to: "+14165550100",
      from: "+14165550999",
      body: "Hello",
      statusCallbackUrl: "https://agent.example.com/status",
    };
    const result = await provider.send(input);

    expect(sendSms).toHaveBeenCalledWith(input);
    expect(result).toEqual({ provider: "TWILIO", providerMessageId: "SM123", status: "queued" });
  });
});
