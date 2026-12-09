import { TwilioService } from "./twilio.service";
import type { TwilioCredentials } from "./twilio-credential.service";

const PLATFORM_SID = `AC${"9".repeat(32)}`;
const OWN_SID = `AC${"1".repeat(32)}`;

describe("TwilioService with a business's own account", () => {
  const config = {
    get: jest.fn((key: string) => ({ "twilio.accountSid": PLATFORM_SID, "twilio.authToken": "platform-token", "twilio.apiKey": "", "twilio.apiSecret": "" })[key]),
  };
  const markProblem = jest.fn();
  const credentials = { markProblem } as never;
  const service = new TwilioService(config as never, credentials);
  const own: TwilioCredentials = {
    source: "ORGANIZATION",
    organizationId: "org-1",
    credentialId: "cred-1",
    accountSid: OWN_SID,
    authToken: "own-token",
    username: OWN_SID,
    secret: "own-token",
  };
  const basic = (user: string, secret: string) => `Basic ${Buffer.from(`${user}:${secret}`).toString("base64")}`;
  const ok = (json: unknown) => ({ ok: true, status: 200, json: async () => json }) as Response;
  const fail = (status: number, body: unknown) => ({ ok: false, status, json: async () => body }) as Response;

  beforeEach(() => {
    jest.restoreAllMocks();
    markProblem.mockReset();
  });

  it("places a call with the business's account SID in the path and its credentials, never the platform's", async () => {
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(ok({ sid: "CA1", status: "queued" }));
    await service.scoped(own).startOutboundCall({ to: "+14155550100", from: "+14165550001", voiceUrl: "https://x/voice", statusCallbackUrl: "https://x/status" });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${OWN_SID}/Calls.json`);
    expect((init?.headers as Record<string, string>).Authorization).toBe(basic(OWN_SID, "own-token"));
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain(PLATFORM_SID);
  });

  it("keeps the platform account exactly as before", async () => {
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(ok({ sid: "CA1", status: "queued" }));
    await service.startOutboundCall({ to: "+14155550100", from: "+14165550001", voiceUrl: "https://x/voice", statusCallbackUrl: "https://x/status" });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${PLATFORM_SID}/Calls.json`);
    expect((init?.headers as Record<string, string>).Authorization).toBe(basic(PLATFORM_SID, "platform-token"));
  });

  it("uses an API key pair for REST when the credentials carry one", async () => {
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(ok({ sid: OWN_SID, status: "active" }));
    await service.scoped({ ...own, username: `SK${"3".repeat(32)}`, secret: "api-secret" }).validateConnection();
    expect((fetchMock.mock.calls[0][1]?.headers as Record<string, string>).Authorization).toBe(basic(`SK${"3".repeat(32)}`, "api-secret"));
  });

  it("answers an account-level refusal with the distinct account-problem error and records it for that account only", async () => {
    jest.spyOn(global, "fetch").mockResolvedValue(fail(401, { code: 20003, message: "Authenticate" }));
    await expect(service.scoped(own).completeCall("CA1")).rejects.toMatchObject({ code: "TWILIO_ACCOUNT_PROBLEM", status: 422, twilioCode: 20003 });
    expect(markProblem).toHaveBeenCalledWith("org-1", OWN_SID, expect.stringContaining("credentials"));
  });

  it("does not record a problem for credentials that are only being checked", async () => {
    jest.spyOn(global, "fetch").mockResolvedValue(fail(401, { code: 20003, message: "Authenticate" }));
    await expect(service.scoped({ ...own, organizationId: null, credentialId: null }).validateConnection()).rejects.toMatchObject({ code: "TWILIO_ACCOUNT_PROBLEM" });
    expect(markProblem).not.toHaveBeenCalled();
  });

  it("maps suspension, funds and a released caller number to account problems", async () => {
    for (const [status, body] of [
      [403, { code: 20005, message: "Account is not active" }],
      [402, { message: "insufficient funds" }],
      [400, { code: 21606, message: "The From phone number +1416 is not a valid, SMS-capable Twilio phone number" }],
    ] as const) {
      jest.spyOn(global, "fetch").mockResolvedValue(fail(status, body));
      await expect(service.scoped(own).startOutboundCall({ to: "+1", from: "+1", voiceUrl: "u", statusCallbackUrl: "s" })).rejects.toMatchObject({ code: "TWILIO_ACCOUNT_PROBLEM" });
    }
  });

  it("keeps a Twilio outage and a network failure separate from account problems and never records them", async () => {
    jest.spyOn(global, "fetch").mockResolvedValue(fail(503, { message: "down" }));
    await expect(service.scoped(own).completeCall("CA1")).rejects.toMatchObject({ status: 503 });
    jest.spyOn(global, "fetch").mockRejectedValue(new TypeError("fetch failed: ECONNRESET with detail"));
    const error = await service.scoped(own).completeCall("CA1").catch((e: Error) => e);
    expect(error).toMatchObject({ status: 503 });
    expect((error as Error).message).not.toContain("ECONNRESET");
    expect(markProblem).not.toHaveBeenCalled();
  });

  it("leaves the platform account's error text and status exactly as before", async () => {
    jest.spyOn(global, "fetch").mockResolvedValue(fail(401, { code: 20003, message: "Authenticate" }));
    await expect(service.completeCall("CA1")).rejects.toMatchObject({ status: 400, message: "Twilio request failed (20003): Authenticate" });
    expect(markProblem).not.toHaveBeenCalled();
  });

  describe("finding a number on the account", () => {
    const record = (phone: string, extra: Record<string, unknown> = {}) => ({
      sid: `PN${phone.slice(-4)}`,
      phone_number: phone,
      capabilities: { voice: true, sms: true, mms: false },
      voice_url: "https://old.example/voice",
      voice_method: "GET",
      status_callback: "",
      ...extra,
    });

    it("asks for the exact number and compares it exactly", async () => {
      const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(ok({ incoming_phone_numbers: [record("+14165550100"), record("+14165550101")] }));
      const found = await service.scoped(own).findIncomingNumber("+14165550101");
      expect(found?.providerSid).toBe("PN0101");
      expect(found?.config).toMatchObject({ voiceUrl: "https://old.example/voice", voiceMethod: "GET", statusCallback: null });
      const url = String(fetchMock.mock.calls[0][0]);
      expect(url).toContain(`/Accounts/${OWN_SID}/IncomingPhoneNumbers.json?`);
      expect(url).toContain("PhoneNumber=%2B14165550101");
    });

    it("follows pagination inside the account's number list and finds the number on a later page", async () => {
      const list = `/2010-04-01/Accounts/${OWN_SID}/IncomingPhoneNumbers.json`;
      const fetchMock = jest
        .spyOn(global, "fetch")
        .mockResolvedValueOnce(ok({ incoming_phone_numbers: [record("+14165550100")], next_page_uri: `${list}?PageSize=50&Page=1&PageToken=abc` }))
        .mockResolvedValueOnce(ok({ incoming_phone_numbers: [record("+14165550101")], next_page_uri: null }));
      await expect(service.scoped(own).findIncomingNumber("+14165550101")).resolves.toMatchObject({ providerSid: "PN0101" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(String(fetchMock.mock.calls[1][0])).toBe(`https://api.twilio.com${list}?PageSize=50&Page=1&PageToken=abc`);
    });

    it("returns null when no page has the number", async () => {
      jest.spyOn(global, "fetch").mockResolvedValue(ok({ incoming_phone_numbers: [record("+14165550100")], next_page_uri: null }));
      await expect(service.scoped(own).findIncomingNumber("+14165550101")).resolves.toBeNull();
    });

    it("refuses a next page that points anywhere else (the credentials are never sent elsewhere)", async () => {
      const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(ok({ incoming_phone_numbers: [], next_page_uri: "https://evil.example/steal" }));
      await expect(service.scoped(own).findIncomingNumber("+14165550101")).rejects.toMatchObject({ status: 503 });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("fails closed instead of walking an endless list", async () => {
      const list = `/2010-04-01/Accounts/${OWN_SID}/IncomingPhoneNumbers.json`;
      jest.spyOn(global, "fetch").mockResolvedValue(ok({ incoming_phone_numbers: [], next_page_uri: `${list}?Page=1` }));
      await expect(service.scoped(own).findIncomingNumber("+14165550101")).rejects.toMatchObject({ status: 503 });
    });
  });

  it("sets only the voice and status webhooks on one number, and restores the previous values", async () => {
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(ok({ sid: "PN1" }));
    await service.scoped(own).setNumberVoiceConfig("PN1", { voiceUrl: "https://p/voice", statusCallback: "https://p/status" });
    const set = fetchMock.mock.calls[0][1]?.body as URLSearchParams;
    expect(String(fetchMock.mock.calls[0][0])).toBe(`https://api.twilio.com/2010-04-01/Accounts/${OWN_SID}/IncomingPhoneNumbers/PN1.json`);
    expect([...set.keys()].sort()).toEqual(["StatusCallback", "StatusCallbackMethod", "VoiceMethod", "VoiceUrl"]);

    await service.scoped(own).restoreNumberVoiceConfig("PN1", { voiceUrl: "https://old/voice", voiceMethod: "GET", voiceApplicationSid: `AP${"1".repeat(32)}`, statusCallback: null, statusCallbackMethod: null });
    const restore = fetchMock.mock.calls[1][1]?.body as URLSearchParams;
    expect(restore.get("VoiceUrl")).toBe("https://old/voice");
    expect(restore.get("VoiceMethod")).toBe("GET");
    expect(restore.get("StatusCallback")).toBe("");
    expect(restore.get("VoiceApplicationSid")).toBe(`AP${"1".repeat(32)}`);
    expect(restore.has("SmsUrl")).toBe(false);
  });

  describe("deadline and answer shape", () => {
    const fast = new TwilioService({ get: (key: string) => (key === "twilio.requestTimeoutMs" ? 1000 : config.get(key)) } as never, credentials);

    it("a request that never answers fails as a transient 503 after the deadline and never marks the account", async () => {
      jest.spyOn(global, "fetch").mockImplementation(() => new Promise<Response>(() => undefined));
      const started = Date.now();
      await expect(fast.scoped(own).completeCall("CA1")).rejects.toMatchObject({ status: 503 });
      expect(Date.now() - started).toBeLessThan(3000);
      expect(markProblem).not.toHaveBeenCalled();
    });

    it("the platform account gets the same deadline", async () => {
      jest.spyOn(global, "fetch").mockImplementation(() => new Promise<Response>(() => undefined));
      await expect(fast.completeCall("CA1")).rejects.toMatchObject({ status: 503 });
    });

    it("an unreadable, empty or wrong-shaped success answer is refused as a transient failure without raw text", async () => {
      const html = { ok: true, status: 200, json: async () => { throw new SyntaxError("Unexpected token < in JSON"); } } as unknown as Response;
      for (const answer of [html, ok({}), ok([]), ok(null)]) {
        jest.spyOn(global, "fetch").mockResolvedValue(answer);
        const error = await service.scoped(own).validateConnection().catch((e: Error) => e);
        expect(error).toMatchObject({ status: 503 });
        expect((error as Error).message).not.toContain("Unexpected token");
      }
    });

    it("an error object delivered with a success status is treated as the failure it describes", async () => {
      jest.spyOn(global, "fetch").mockResolvedValue(ok({ code: 20003, message: "Authenticate", status: 401 }));
      await expect(service.scoped({ ...own, organizationId: null, credentialId: null }).validateConnection()).rejects.toMatchObject({ code: "TWILIO_ACCOUNT_PROBLEM" });
    });

    it("a destination problem fails that call as a bad request and does not mark the account", async () => {
      jest.spyOn(global, "fetch").mockResolvedValue(fail(400, { code: 21219, message: "The phone number is unverified." }));
      await expect(service.scoped(own).startOutboundCall({ to: "+1", from: "+1", voiceUrl: "u", statusCallbackUrl: "s" })).rejects.toMatchObject({ status: 400 });
      expect(markProblem).not.toHaveBeenCalled();
    });
  });

  describe("call refusals carry a stable code", () => {
    const start = (svc: TwilioService) =>
      svc.startOutboundCall({ to: "+14155550100", from: "+14165550001", voiceUrl: "https://x/voice", statusCallbackUrl: "https://x/status" });
    const rejected = async (promise: Promise<unknown>) => {
      const error = (await promise.then(
        () => null,
        (e) => e,
      )) as { getStatus(): number; getResponse(): Record<string, unknown> };
      return { status: error.getStatus(), body: error.getResponse() };
    };

    it.each([21215, 21216, 21219, 21408, 21608])("answers 400 DESTINATION_NOT_ALLOWED for %s and never marks the account", async (code) => {
      jest.spyOn(global, "fetch").mockResolvedValue(fail(400, { code, message: "x" }));
      const result = await rejected(start(service.scoped(own)));
      expect(result.status).toBe(400);
      expect(result.body).toMatchObject({ code: "DESTINATION_NOT_ALLOWED" });
      expect(typeof result.body.message).toBe("string");
      expect(markProblem).not.toHaveBeenCalled();
    });

    it.each([21211, 21214, 21217, 21401])("answers 400 INVALID_DESTINATION for %s", async (code) => {
      jest.spyOn(global, "fetch").mockResolvedValue(fail(400, { code, message: "bad number" }));
      const result = await rejected(start(service.scoped(own)));
      expect(result).toEqual({ status: 400, body: { code: "INVALID_DESTINATION", message: "This phone number is not a valid destination." } });
      expect(markProblem).not.toHaveBeenCalled();
    });

    it("answers 400 CALL_REJECTED with a cleaned message for any other Twilio 400", async () => {
      jest.spyOn(global, "fetch").mockResolvedValue(fail(400, { code: 21201, message: `No "To" number ${OWN_SID}\nnext` }));
      const result = await rejected(start(service.scoped(own)));
      expect(result.status).toBe(400);
      expect(result.body.code).toBe("CALL_REJECTED");
      expect(result.body.message).not.toContain(OWN_SID);
      expect(String(result.body.message)).not.toContain("\n");
    });

    it("gives the platform account the same codes and keeps its message", async () => {
      jest.spyOn(global, "fetch").mockResolvedValue(fail(400, { code: 21211, message: "invalid To" }));
      const result = await rejected(start(service));
      expect(result).toEqual({ status: 400, body: { code: "INVALID_DESTINATION", message: "Twilio request failed (21211): invalid To" } });
    });
  });
});
