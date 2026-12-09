import { createHmac } from "node:crypto";
import { PortEncryptionService } from "../port-request/port-encryption.service";
import { TwilioCredentialService } from "./twilio-credential.service";
import { TwilioSignatureService } from "./twilio-signature.service";
import { TwilioWebhookAuthService } from "./twilio-webhook-auth.service";

const URL_VOICE = "https://api.example.com/api/v1/webhooks/twilio/voice";
const PLATFORM = { sid: `AC${"9".repeat(32)}`, token: "platform-token-0000000000000000" };
const BIZ_A = { sid: `AC${"a".repeat(32)}`, token: "a-business-token-aaaaaaaaaaaaaaa", org: "org-a", cred: "cred-a" };
const BIZ_B = { sid: `AC${"b".repeat(32)}`, token: "b-business-token-bbbbbbbbbbbbbbb", org: "org-b", cred: "cred-b" };

function sign(url: string, params: Record<string, string>, token: string) {
  const payload = Object.keys(params).sort().reduce((acc, key) => `${acc}${key}${params[key]}`, url);
  return createHmac("sha1", token).update(payload).digest("base64");
}

describe("TwilioWebhookAuthService", () => {
  const encryption = new PortEncryptionService({ get: (key: string) => (key === "PORTING_ENCRYPTION_KEY" ? "unit-test-key" : undefined) } as never);
  const config = {
    get: (key: string) => ({ "twilio.accountSid": PLATFORM.sid, "twilio.authToken": PLATFORM.token, "twilio.apiKey": "", "twilio.apiSecret": "" })[key],
  };
  const rows = [BIZ_A, BIZ_B].map((biz) => ({
    id: biz.cred,
    organizationId: biz.org,
    accountSid: biz.sid,
    authTokenEncrypted: encryption.encrypt(biz.token),
    apiKeySid: null,
    apiKeySecretEncrypted: null,
    status: "ACTIVE",
    lastError: null,
  }));
  const calls = new Map<string, string>(); // call sid -> organisation
  const numbers = new Map<string, string>(); // e164 -> organisation
  const messages = new Map<string, string>();
  const prisma = {
    call: { findUnique: jest.fn(async ({ where }: { where: { twilioCallSid: string } }) => (calls.has(where.twilioCallSid) ? { organizationId: calls.get(where.twilioCallSid) } : null)) },
    communicationMessage: { findFirst: jest.fn(async ({ where }: { where: { providerMessageId: string } }) => (messages.has(where.providerMessageId) ? { organizationId: messages.get(where.providerMessageId) } : null)) },
    phoneNumber: { findUnique: jest.fn(async ({ where }: { where: { phoneNumber: string } }) => (numbers.has(where.phoneNumber) ? { organizationId: numbers.get(where.phoneNumber) } : null)) },
    organizationTwilioCredential: {
      findUnique: jest.fn(async ({ where }: { where: { organizationId?: string; id?: string } }) => rows.find((row) => row.organizationId === where.organizationId || row.id === where.id) ?? null),
      findFirst: jest.fn(async ({ where }: { where: { accountSid: string } }) => rows.find((row) => row.accountSid === where.accountSid) ?? null),
    },
  };
  const credentials = new TwilioCredentialService(prisma as never, encryption, config as never);
  const auth = new TwilioWebhookAuthService(prisma as never, credentials, new TwilioSignatureService(config as never));

  beforeEach(() => {
    calls.clear();
    numbers.clear();
    messages.clear();
    numbers.set("+14165550001", "org-a"); // a business with its own account
    numbers.set("+14165550002", "org-b"); // another business with its own account
    numbers.set("+14165550009", "org-plain"); // an organisation on the platform account
    calls.set("CA_A", "org-a");
    calls.set("CA_B", "org-b");
    calls.set("CA_PLAIN", "org-plain");
  });

  const request = (params: Record<string, string>, token: string, url = URL_VOICE) => ({ url, params, signature: sign(url, params, token) });

  it("accepts a request of a business's own account signed with that account's token", async () => {
    const params = { AccountSid: BIZ_A.sid, CallSid: "CA_A", From: "+14155550100", To: "+14165550001" };
    await expect(auth.authenticate(request(params, BIZ_A.token))).resolves.toEqual({ source: "ORGANIZATION", organizationId: "org-a" });
  });

  it("finds the owner by the called number for a new inbound call", async () => {
    const params = { AccountSid: BIZ_A.sid, CallSid: "CA_NEW", From: "+14155550100", To: "+14165550001", Direction: "inbound" };
    await expect(auth.authenticate(request(params, BIZ_A.token))).resolves.toEqual({ source: "ORGANIZATION", organizationId: "org-a" });
  });

  it("finds the owner by the caller number for an outbound call whose record does not exist yet", async () => {
    const params = { AccountSid: BIZ_A.sid, CallSid: "CA_NEW", From: "+14165550001", To: "+14155550100", Direction: "outbound-api" };
    await expect(auth.authenticate(request(params, BIZ_A.token))).resolves.toEqual({ source: "ORGANIZATION", organizationId: "org-a" });
  });

  it("refuses a request signed with business A's token that acts on business B's call", async () => {
    const params = { AccountSid: BIZ_A.sid, CallSid: "CA_B", From: "+14155550100", To: "+14165550002" };
    await expect(auth.authenticate(request(params, BIZ_A.token))).resolves.toBeNull();
  });

  it("refuses A's token and A's account SID on B's number", async () => {
    const params = { AccountSid: BIZ_A.sid, CallSid: "CA_NEW", From: "+14155550100", To: "+14165550002", Direction: "inbound" };
    await expect(auth.authenticate(request(params, BIZ_A.token))).resolves.toBeNull();
  });

  it("refuses B's own account SID signed with A's token even on B's own call", async () => {
    const params = { AccountSid: BIZ_B.sid, CallSid: "CA_B", To: "+14165550002", From: "+14155550100" };
    await expect(auth.authenticate(request(params, BIZ_A.token))).resolves.toBeNull();
  });

  it("never lets the platform token validate a request for a business's own call or number", async () => {
    const params = { AccountSid: BIZ_A.sid, CallSid: "CA_A", From: "+14155550100", To: "+14165550001" };
    await expect(auth.authenticate(request(params, PLATFORM.token))).resolves.toBeNull();
    const platformSid = { AccountSid: PLATFORM.sid, CallSid: "CA_A", From: "+14155550100", To: "+14165550001" };
    await expect(auth.authenticate(request(platformSid, PLATFORM.token))).resolves.toBeNull();
  });

  it("requires the account SID for a business that has its own account", async () => {
    const params = { CallSid: "CA_A", From: "+14155550100", To: "+14165550001" };
    await expect(auth.authenticate(request(params, BIZ_A.token))).resolves.toBeNull();
  });

  it("keeps validating an organisation without its own account with the platform token, as before", async () => {
    const params = { AccountSid: PLATFORM.sid, CallSid: "CA_PLAIN", From: "+14155550100", To: "+14165550009" };
    await expect(auth.authenticate(request(params, PLATFORM.token))).resolves.toEqual({ source: "PLATFORM", organizationId: "org-plain" });
    const withoutSid = { CallSid: "CA_PLAIN", From: "+14155550100", To: "+14165550009" };
    await expect(auth.authenticate(request(withoutSid, PLATFORM.token))).resolves.toEqual({ source: "PLATFORM", organizationId: "org-plain" });
    await expect(auth.authenticate(request(params, "wrong-token"))).resolves.toBeNull();
  });

  it("refuses a request that claims a business's account but targets a platform-account organisation, whoever signed it", async () => {
    const claimsA = { AccountSid: BIZ_A.sid, CallSid: "CA_PLAIN", From: "+14155550100", To: "+14165550009" };
    await expect(auth.authenticate(request(claimsA, BIZ_A.token))).resolves.toBeNull();
    await expect(auth.authenticate(request(claimsA, PLATFORM.token))).resolves.toBeNull();
  });

  it("lets a known call decide the owner over the numbers in the request", async () => {
    const params = { AccountSid: BIZ_A.sid, CallSid: "CA_PLAIN", From: "+14155550100", To: "+14165550001" };
    await expect(auth.authenticate(request(params, BIZ_A.token))).resolves.toBeNull();
  });

  it("uses the message's owner for delivery callbacks", async () => {
    messages.set("SM_A", "org-a");
    const params = { AccountSid: BIZ_A.sid, MessageSid: "SM_A", MessageStatus: "delivered", From: "+14165550001", To: "+14155550100" };
    const sms = "https://api.example.com/api/v1/webhooks/twilio/sms/status";
    await expect(auth.authenticate(request(params, BIZ_A.token, sms))).resolves.toEqual({ source: "ORGANIZATION", organizationId: "org-a" });
    await expect(auth.authenticate(request({ ...params, AccountSid: BIZ_B.sid }, BIZ_B.token, sms))).resolves.toBeNull();
  });

  it("validates an unknown call to an unknown number with the platform token only", async () => {
    const params = { CallSid: "CA_X", From: "+14155550100", To: "+19995550000" };
    await expect(auth.authenticate(request(params, PLATFORM.token))).resolves.toEqual({ source: "PLATFORM", organizationId: null });
    await expect(auth.authenticate(request(params, BIZ_A.token))).resolves.toBeNull();
  });

  it("refuses a missing signature and a signature for another address", async () => {
    const params = { AccountSid: BIZ_A.sid, CallSid: "CA_A", From: "+14155550100", To: "+14165550001" };
    await expect(auth.authenticate({ url: URL_VOICE, params, signature: undefined })).resolves.toBeNull();
    const other = request(params, BIZ_A.token, "https://api.example.com/other");
    await expect(auth.authenticate({ url: URL_VOICE, params, signature: other.signature })).resolves.toBeNull();
  });

  describe("media stream owner", () => {
    it("accepts a stream signed by the credential that owns the call", async () => {
      await expect(auth.assertStreamOwner({ credentialId: BIZ_A.cred }, "CA_A", BIZ_A.sid)).resolves.toBeUndefined();
    });

    it("refuses a stream signed by another business's credential, by the platform, or with another account SID", async () => {
      await expect(auth.assertStreamOwner({ credentialId: BIZ_B.cred }, "CA_A", BIZ_A.sid)).rejects.toMatchObject({ status: 403 });
      await expect(auth.assertStreamOwner({ credentialId: null }, "CA_A")).rejects.toMatchObject({ status: 403 });
      await expect(auth.assertStreamOwner(undefined, "CA_A")).rejects.toMatchObject({ status: 403 });
      await expect(auth.assertStreamOwner({ credentialId: BIZ_A.cred }, "CA_A", BIZ_B.sid)).rejects.toMatchObject({ status: 403 });
    });

    it("accepts a platform-signed stream for a platform-account call and refuses a business-signed one", async () => {
      await expect(auth.assertStreamOwner({ credentialId: null }, "CA_PLAIN", PLATFORM.sid)).resolves.toBeUndefined();
      await expect(auth.assertStreamOwner({ credentialId: BIZ_A.cred }, "CA_PLAIN")).rejects.toMatchObject({ status: 403 });
      await expect(auth.assertStreamOwner({ credentialId: null }, "CA_PLAIN", BIZ_A.sid)).rejects.toMatchObject({ status: 403 });
    });
  });
});
