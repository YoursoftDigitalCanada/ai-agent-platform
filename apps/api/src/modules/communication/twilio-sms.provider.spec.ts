import { TwilioSMSProvider } from "./twilio-sms.provider";

describe("TwilioSMSProvider", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it("sends through the Twilio Messages API and returns the provider SID", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: jest.fn().mockResolvedValue({ sid: "SM123", status: "queued" }),
    }) as never;
    const provider = new TwilioSMSProvider({
      get: jest.fn(
        (key: string) =>
          ({
            "twilio.accountSid": "AC123",
            "twilio.authToken": "secret",
          })[key],
      ),
    } as never);

    const result = await provider.send({
      to: "+14165550100",
      from: "+14165550999",
      body: "Hello",
      statusCallbackUrl: "https://agent.example.com/status",
    });

    expect(global.fetch).toHaveBeenCalledWith(
      "https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json",
      expect.objectContaining({ method: "POST", body: expect.any(URLSearchParams) }),
    );
    expect(result.providerMessageId).toBe("SM123");
  });
});
