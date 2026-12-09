import { PortEncryptionService } from "../port-request/port-encryption.service";
import { TwilioCredentialService } from "./twilio-credential.service";

const SID = `AC${"1".repeat(32)}`;
const TOKEN = "t".repeat(32);

describe("TwilioCredentialService", () => {
  const encryption = new PortEncryptionService({ get: (key: string) => (key === "PORTING_ENCRYPTION_KEY" ? "unit-test-key" : undefined) } as never);
  const values: Record<string, string> = {
    "twilio.accountSid": `AC${"9".repeat(32)}`,
    "twilio.authToken": "platform-token-value",
    "twilio.apiKey": "",
    "twilio.apiSecret": "",
  };
  const config = { get: jest.fn((key: string) => values[key]) };
  const table = {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    upsert: jest.fn(),
    updateMany: jest.fn(),
    deleteMany: jest.fn(),
  };
  const service = new TwilioCredentialService({ organizationTwilioCredential: table } as never, encryption, config as never);

  const row = (extra: Record<string, unknown> = {}) => ({
    id: "cred-1",
    organizationId: "org-1",
    accountSid: SID,
    authTokenEncrypted: encryption.encrypt(TOKEN),
    apiKeySid: null,
    apiKeySecretEncrypted: null,
    status: "ACTIVE",
    lastError: null,
    ...extra,
  });

  beforeEach(() => jest.clearAllMocks());

  it("gives an organisation without a row nothing, so it keeps using the platform account", async () => {
    table.findUnique.mockResolvedValue(null);
    await expect(service.forOrganization("org-1")).resolves.toBeNull();
    await expect(service.accountScope("org-1")).resolves.toBeNull();
    expect(service.platform()).toMatchObject({ source: "PLATFORM", accountSid: values["twilio.accountSid"], username: values["twilio.accountSid"], secret: "platform-token-value" });
  });

  it("decrypts an organisation's own credentials and never returns the platform account for it", async () => {
    table.findUnique.mockResolvedValue(row());
    const credentials = await service.forOrganization("org-1");
    expect(credentials).toMatchObject({ source: "ORGANIZATION", organizationId: "org-1", credentialId: "cred-1", accountSid: SID, authToken: TOKEN, username: SID, secret: TOKEN });
    expect(JSON.stringify(credentials)).not.toContain("platform-token-value");
  });

  it("uses an API key pair for REST requests when one is stored, and the account token for signatures", () => {
    const credentials = service.toCredentials(row({ apiKeySid: `SK${"2".repeat(32)}`, apiKeySecretEncrypted: encryption.encrypt("api-secret-value") }) as never);
    expect(credentials.username).toBe(`SK${"2".repeat(32)}`);
    expect(credentials.secret).toBe("api-secret-value");
    expect(credentials.authToken).toBe(TOKEN);
  });

  it("stores the token encrypted, never in clear text", async () => {
    table.upsert.mockImplementation(async (args: { create: { authTokenEncrypted: string } }) => args.create);
    await service.save("org-1", { accountSid: SID, authToken: TOKEN });
    const call = table.upsert.mock.calls[0][0];
    expect(JSON.stringify(call)).not.toContain(TOKEN);
    expect(encryption.decrypt(call.create.authTokenEncrypted)).toBe(TOKEN);
    expect(call.update).toMatchObject({ status: "ACTIVE", lastError: null });
  });

  it("refuses to use an account that is known to be broken, without contacting anyone", async () => {
    table.findUnique.mockResolvedValue({ status: "PROBLEM", lastError: "The Twilio account is not active." });
    await expect(service.assertUsable("org-1")).rejects.toMatchObject({ code: "TWILIO_ACCOUNT_PROBLEM", status: 422 });
    table.findUnique.mockResolvedValue({ status: "ACTIVE", lastError: null });
    await expect(service.assertUsable("org-1")).resolves.toBeUndefined();
    table.findUnique.mockResolvedValue(null);
    await expect(service.assertUsable("org-1")).resolves.toBeUndefined();
  });

  it("records a problem only for the credentials that failed, as one clean line", async () => {
    await service.markProblem("org-1", SID, `bad\ntoken ${"a".repeat(32)}`);
    expect(table.updateMany).toHaveBeenCalledWith({
      where: { organizationId: "org-1", accountSid: SID },
      data: expect.objectContaining({ status: "PROBLEM", lastError: "bad token [redacted]" }),
    });
  });

  it("answers whether an account SID is some organisation's own account", async () => {
    table.findFirst.mockResolvedValue({ id: "x" });
    await expect(service.isOrganizationAccount(SID)).resolves.toBe(true);
    table.findFirst.mockResolvedValue(null);
    await expect(service.isOrganizationAccount(SID)).resolves.toBe(false);
  });
});
