import { TelephonyProviderFactory } from "./telephony-provider.factory";

describe("TelephonyProviderFactory.forOrganization", () => {
  const scopedProvider = { name: "TWILIO", scoped: true };
  const twilio = { name: "TWILIO", scoped: jest.fn(() => scopedProvider) };
  const exotel = { name: "EXOTEL" };
  const config = { get: jest.fn((key: string) => (key === "telephony.providers.IN" ? undefined : undefined)) };
  const credentials = { forOrganization: jest.fn() };
  const factory = new TelephonyProviderFactory(config as never, twilio as never, exotel as never, credentials as never);

  beforeEach(() => jest.clearAllMocks());

  it("gives an organisation without its own credentials exactly what resolve gives", async () => {
    credentials.forOrganization.mockResolvedValue(null);
    await expect(factory.forOrganization("org-1", { organizationCountry: "CA" })).resolves.toBe(twilio);
    await expect(factory.forOrganization("org-1", { organizationCountry: "IN" })).resolves.toBe(exotel);
    await expect(factory.forOrganization("org-1")).resolves.toBe(factory.resolve());
    expect(twilio.scoped).not.toHaveBeenCalled();
  });

  it("gives a business with its own credentials a Twilio provider bound to them, whatever its country", async () => {
    const own = { accountSid: "AC1" };
    credentials.forOrganization.mockResolvedValue(own);
    await expect(factory.forOrganization("org-2", { organizationCountry: "IN" })).resolves.toBe(scopedProvider);
    expect(twilio.scoped).toHaveBeenCalledWith(own);
    expect(credentials.forOrganization).toHaveBeenCalledWith("org-2");
  });

  it("behaves like resolve when no credential service is wired", async () => {
    const plain = new TelephonyProviderFactory(config as never, twilio as never, exotel as never);
    await expect(plain.forOrganization("org-1", { organizationCountry: "CA" })).resolves.toBe(twilio);
  });
});
