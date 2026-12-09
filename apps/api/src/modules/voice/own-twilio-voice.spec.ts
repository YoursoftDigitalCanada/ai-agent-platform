import { ForbiddenException, NotFoundException } from "@nestjs/common";
import { OutboundCallController } from "../outbound-call/outbound-call.controller";
import { DeliveryWebhookService } from "../communication/delivery-webhook.service";
import { MediaStreamService } from "../media-stream/media-stream.service";
import { IncomingCallService } from "./incoming-call.service";
import { TwiMLResponseService } from "./twiml-response.service";
import { TwilioWebhookGuard } from "./twilio-webhook.guard";
import { VoiceWebhookUrlService } from "./voice-webhook-url.service";

const CRED_ID = "0b0e7a1c-5d0a-4a53-9a7e-1c9d6f6d3a11";

describe("voice paths for a business with its own Twilio account", () => {
  describe("stream address", () => {
    const urls = new VoiceWebhookUrlService({ getOrThrow: () => "https://api.example.com" } as never);
    const twiml = new TwiMLResponseService(urls);

    it("names the credential in the stream address only for a business with its own account", () => {
      expect(urls.mediaStreamUrl("TWILIO")).toBe("wss://api.example.com/ws/twilio-media");
      expect(urls.mediaStreamUrl("TWILIO", CRED_ID)).toBe(`wss://api.example.com/ws/twilio-media/${CRED_ID}`);
      expect(twiml.routing("TWILIO")).toContain('<Stream url="wss://api.example.com/ws/twilio-media" />');
      expect(twiml.routing("TWILIO", CRED_ID)).toContain(`<Stream url="wss://api.example.com/ws/twilio-media/${CRED_ID}" />`);
    });

    it("answers an incoming call of a business with its own account with its own stream address, and others as before", async () => {
      const routing = { resolve: jest.fn().mockResolvedValue({ id: "p", organizationId: "org-1", agentId: "a", agent: { name: "A" } }) };
      const calls = { createInbound: jest.fn().mockResolvedValue({ id: "c", status: "RINGING", createdAt: new Date() }), createAuditEvent: jest.fn(), updateStatus: jest.fn() };
      const phoneNumbers = { findForwardingLoopSource: jest.fn().mockResolvedValue(null), findByPhoneNumber: jest.fn() };
      const fakeTwiml = { routing: jest.fn((_provider?: string, id?: string) => (id ? `<own ${id}/>` : "<platform/>")), unavailable: jest.fn() };
      const metrics = { now: () => 0, observe: jest.fn(), increment: jest.fn() };
      const credentials = { findRow: jest.fn() };
      const service = new IncomingCallService(
        routing as never, phoneNumbers as never, calls as never, fakeTwiml as never, metrics as never,
        undefined, undefined, undefined, undefined, undefined, undefined, credentials as never,
      );
      const payload = { CallSid: "CA1", From: "+14155550100", To: "+14165550001", Direction: "inbound" };

      credentials.findRow.mockResolvedValue({ id: CRED_ID });
      await expect(service.handle(payload)).resolves.toBe(`<own ${CRED_ID}/>`);
      credentials.findRow.mockResolvedValue(null);
      await expect(service.handle(payload)).resolves.toBe("<platform/>");
      expect(fakeTwiml.routing).toHaveBeenLastCalledWith(undefined);
    });
  });

  describe("voice webhook guard", () => {
    const context = (signature: string) => ({
      switchToHttp: () => ({ getRequest: () => ({ headers: { "x-twilio-signature": signature }, body: { CallSid: "CA1", To: "+14165550001", From: "+14155550100" } }) }),
    });
    const make = (auth: unknown, signatures = { validateRequest: jest.fn().mockReturnValue(true) }) =>
      new TwilioWebhookGuard(
        signatures as never,
        { voiceUrl: () => "https://api.example.com/api/v1/webhooks/twilio/voice" } as never,
        { findByPhoneNumber: jest.fn().mockResolvedValue(null) } as never,
        { createAuditEvent: jest.fn() } as never,
        auth as never,
      );

    it("lets the account-aware authenticator decide, and does not fall back to the platform token", async () => {
      const signatures = { validateRequest: jest.fn().mockReturnValue(true) };
      const auth = { authenticate: jest.fn().mockResolvedValue(null) };
      await expect(make(auth, signatures).canActivate(context("sig") as never)).rejects.toBeInstanceOf(ForbiddenException);
      expect(auth.authenticate).toHaveBeenCalledWith(expect.objectContaining({ url: "https://api.example.com/api/v1/webhooks/twilio/voice", signature: "sig" }));
      expect(signatures.validateRequest).not.toHaveBeenCalled();

      auth.authenticate.mockResolvedValue({ source: "ORGANIZATION", organizationId: "org-1" });
      await expect(make(auth, signatures).canActivate(context("sig") as never)).resolves.toBe(true);
    });
  });

  describe("outbound status callback", () => {
    const request = { url: "/api/v1/webhooks/twilio/outbound-status", headers: { "x-twilio-signature": "sig" } };
    const make = (auth: unknown, outbound: unknown) =>
      new OutboundCallController(
        outbound as never, {} as never, { validateRequest: jest.fn().mockReturnValue(true) } as never, {} as never,
        { get: () => "https://api.example.com" } as never, auth as never,
      );
    const body = { CallSid: "CA1", CallStatus: "completed", AccountSid: "AC1" };

    it("refuses a callback the authenticator refuses", async () => {
      const outbound = { handleStatusCallback: jest.fn() };
      const controller = make({ authenticate: jest.fn().mockResolvedValue(null) }, outbound);
      await expect(controller.status(body, request as never)).rejects.toBeInstanceOf(ForbiddenException);
      expect(outbound.handleStatusCallback).not.toHaveBeenCalled();
    });

    it("limits the update to the organisation that signed it, and ignores calls that are not outbound calls", async () => {
      const outbound = { handleStatusCallback: jest.fn().mockResolvedValue({}) };
      const controller = make({ authenticate: jest.fn().mockResolvedValue({ source: "ORGANIZATION", organizationId: "org-1" }) }, outbound);
      await controller.status(body, request as never);
      expect(outbound.handleStatusCallback).toHaveBeenCalledWith(expect.objectContaining({ providerCallSid: "CA1", organizationId: "org-1" }));

      outbound.handleStatusCallback.mockRejectedValue(new NotFoundException());
      await expect(controller.status(body, request as never)).resolves.toEqual({ ok: true });
    });

    it("does not add an organisation filter for a platform-account callback (unchanged behaviour)", async () => {
      const outbound = { handleStatusCallback: jest.fn().mockResolvedValue({}) };
      const controller = make({ authenticate: jest.fn().mockResolvedValue({ source: "PLATFORM", organizationId: "org-9" }) }, outbound);
      await controller.status(body, request as never);
      expect(outbound.handleStatusCallback.mock.calls[0][0]).not.toHaveProperty("organizationId");
      outbound.handleStatusCallback.mockRejectedValue(new NotFoundException());
      await expect(controller.status(body, request as never)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe("SMS callbacks", () => {
    it("validate through the account-aware authenticator", async () => {
      const auth = { authenticate: jest.fn().mockResolvedValue(null) };
      const signatures = { validateRequest: jest.fn().mockReturnValue(true) };
      const messages = { findByProviderId: jest.fn() };
      const service = new DeliveryWebhookService(
        signatures as never, { getOrThrow: () => "https://agent.example.com" } as never, messages as never, {} as never,
        undefined, undefined, undefined, auth as never,
      );
      await expect(service.status({ MessageSid: "SM1", AccountSid: "AC1" }, "sig")).rejects.toBeInstanceOf(ForbiddenException);
      expect(auth.authenticate).toHaveBeenCalledWith({ url: "https://agent.example.com/api/v1/webhooks/twilio/sms/status", params: { MessageSid: "SM1", AccountSid: "AC1" }, signature: "sig" });
      expect(signatures.validateRequest).not.toHaveBeenCalled();
      expect(messages.findByProviderId).not.toHaveBeenCalled();
    });
  });

  describe("media stream start", () => {
    it("checks that the account that signed the connection owns the call before starting anything", async () => {
      const lifecycle = { start: jest.fn() };
      const assertStreamOwner = jest.fn().mockRejectedValue(new ForbiddenException());
      const service = new MediaStreamService(
        lifecycle as never, {} as never, {} as never, {} as never, { assertStreamOwner } as never,
      );
      service.registerConnection("conn-1", { credentialId: CRED_ID });
      service.registerConnection("conn-1"); // a second "connected" must not drop the authentication
      await expect(
        service.handleEvent("conn-1", { event: "start", start: { streamSid: "MZ1", callSid: "CA1", accountSid: "AC1" } }, () => true, () => undefined),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(assertStreamOwner).toHaveBeenCalledWith({ credentialId: CRED_ID }, "CA1", "AC1");
      expect(lifecycle.start).not.toHaveBeenCalled();
    });
  });
});
