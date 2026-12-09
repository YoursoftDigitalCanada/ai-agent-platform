import { BadRequestException } from "@nestjs/common";
import { TwilioOutboundCallProvider } from "./twilio-outbound-call.provider";

describe("TwilioOutboundCallProvider", () => {
  const dial = jest.fn().mockResolvedValue({ provider: "TWILIO", providerCallSid: "CA1", status: "queued" });
  const endCall = jest.fn().mockResolvedValue(undefined);
  const provider = { name: "TWILIO", createOutboundCall: dial, endCall };
  const telephony = { forOrganization: jest.fn(async () => provider), resolve: jest.fn(() => provider) };
  const prisma = { phoneNumber: { findFirst: jest.fn() }, outboundCall: { findFirst: jest.fn() } };
  const urls = {
    voiceUrl: jest.fn(() => "https://api.example.com/api/v1/webhooks/twilio/voice"),
    outboundStatusUrl: jest.fn(() => "https://api.example.com/api/v1/webhooks/twilio/outbound-status"),
    mediaStreamUrl: jest.fn(),
  };
  const service = new TwilioOutboundCallProvider(telephony as never, prisma as never, urls as never);

  beforeEach(() => jest.clearAllMocks());

  it("asks for the calling organisation's provider, so its own account places the call", async () => {
    prisma.phoneNumber.findFirst.mockResolvedValue({ organizationId: "org-1", provider: "TWILIO", countryCode: "CA", country: "CA" });
    await service.startCall({ organizationId: "org-1", to: "+14155550100", from: "+14165550001" });
    expect(telephony.forOrganization).toHaveBeenCalledWith("org-1", { provider: "TWILIO", organizationCountry: "CA" });
    expect(dial).toHaveBeenCalledWith({
      to: "+14155550100",
      from: "+14165550001",
      voiceUrl: "https://api.example.com/api/v1/webhooks/twilio/voice",
      statusCallbackUrl: "https://api.example.com/api/v1/webhooks/twilio/outbound-status",
    });
  });

  it("never dials from a number that belongs to another organisation", async () => {
    prisma.phoneNumber.findFirst.mockResolvedValue({ organizationId: "org-2", provider: "TWILIO", countryCode: "CA", country: "CA" });
    await expect(service.startCall({ organizationId: "org-1", to: "+14155550100", from: "+14165550001" })).rejects.toBeInstanceOf(BadRequestException);
    expect(dial).not.toHaveBeenCalled();
  });

  it("cancels and hangs up with the account of the organisation that owns the call", async () => {
    prisma.outboundCall.findFirst.mockResolvedValue({ organizationId: "org-1", phoneNumber: { provider: "TWILIO", countryCode: "CA", country: "CA" } });
    await service.cancelCall("CA1");
    expect(telephony.forOrganization).toHaveBeenCalledWith("org-1", { provider: "TWILIO", organizationCountry: "CA" });
    expect(endCall).toHaveBeenCalledWith("CA1", { status: "canceled" });
    await service.leaveVoicemailOrHangUp({ providerCallSid: "CA1", mode: "HANG_UP", message: "x" });
    expect(telephony.forOrganization).toHaveBeenCalledTimes(2);
  });
});
