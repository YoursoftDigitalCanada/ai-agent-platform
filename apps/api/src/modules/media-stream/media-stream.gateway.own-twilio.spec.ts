import { createHmac } from "node:crypto";
import { PortEncryptionService } from "../port-request/port-encryption.service";
import { TwilioCredentialService } from "../twilio/twilio-credential.service";
import { TwilioSignatureService } from "../twilio/twilio-signature.service";
import { MediaStreamGateway } from "./media-stream.gateway";

const CRED_ID = "0b0e7a1c-5d0a-4a53-9a7e-1c9d6f6d3a11";
const OWN_TOKEN = "own-business-token-0000000000000";
const PLATFORM_TOKEN = "platform-token-1111111111111111";
const BASE = "wss://agent-api.example.com/ws/twilio-media";

const sign = (url: string, token: string) => createHmac("sha1", token).update(url).digest("base64");

describe("MediaStreamGateway handshake with a business's own Twilio account", () => {
  const encryption = new PortEncryptionService({ get: (key: string) => (key === "PORTING_ENCRYPTION_KEY" ? "unit-test-key" : undefined) } as never);
  const config = {
    getOrThrow: () => "https://agent-api.example.com",
    get: (key: string) => ({ "twilio.authToken": PLATFORM_TOKEN, "twilio.accountSid": "AC9", "twilio.apiKey": "", "twilio.apiSecret": "" })[key],
  };
  const prisma = {
    organizationTwilioCredential: {
      findUnique: jest.fn(async ({ where }: { where: { id?: string } }) =>
        where.id === CRED_ID
          ? { id: CRED_ID, organizationId: "org-1", accountSid: `AC${"1".repeat(32)}`, authTokenEncrypted: encryption.encrypt(OWN_TOKEN), apiKeySid: null, apiKeySecretEncrypted: null }
          : null,
      ),
    },
  };
  const credentials = new TwilioCredentialService(prisma as never, encryption, config as never);
  const mediaStreams = { registerConnection: jest.fn(), handleDisconnect: jest.fn() };
  const gateway = new MediaStreamGateway(
    {} as never, mediaStreams as never, config as never, new TwilioSignatureService(config as never), { validateStreamToken: jest.fn() } as never, credentials,
  );
  const upgrade = (url: string, signature: string) => {
    const socket = { write: jest.fn(), destroy: jest.fn(), on: jest.fn(), end: jest.fn(), writable: true };
    return (gateway as unknown as { handleUpgrade: (r: unknown, s: unknown, h: Buffer) => Promise<void> })
      .handleUpgrade({ url, headers: { "sec-websocket-key": "k", "x-twilio-signature": signature } }, socket, Buffer.alloc(0))
      .then(() => socket);
  };

  beforeEach(() => jest.clearAllMocks());

  it("accepts the credential's address signed with that credential's token and remembers who signed", async () => {
    const socket = await upgrade(`/ws/twilio-media/${CRED_ID}`, sign(`${BASE}/${CRED_ID}`, OWN_TOKEN));
    expect(socket.destroy).not.toHaveBeenCalled();
    expect(mediaStreams.registerConnection).toHaveBeenCalledWith(expect.any(String), { credentialId: CRED_ID });
  });

  it("refuses the credential's address signed with the platform token", async () => {
    const socket = await upgrade(`/ws/twilio-media/${CRED_ID}`, sign(`${BASE}/${CRED_ID}`, PLATFORM_TOKEN));
    expect(socket.write).toHaveBeenCalledWith("HTTP/1.1 403 Forbidden\r\n\r\n");
    expect(mediaStreams.registerConnection).not.toHaveBeenCalled();
  });

  it("refuses the plain address signed with a business token, and accepts it signed by the platform", async () => {
    const refused = await upgrade("/ws/twilio-media", sign(BASE, OWN_TOKEN));
    expect(refused.destroy).toHaveBeenCalled();
    const accepted = await upgrade("/ws/twilio-media", sign(BASE, PLATFORM_TOKEN));
    expect(accepted.destroy).not.toHaveBeenCalled();
    expect(mediaStreams.registerConnection).toHaveBeenCalledWith(expect.any(String), { credentialId: null });
  });

  it("refuses an unknown credential and a malformed address", async () => {
    const unknown = "11111111-1111-4111-8111-111111111111";
    expect((await upgrade(`/ws/twilio-media/${unknown}`, sign(`${BASE}/${unknown}`, OWN_TOKEN))).destroy).toHaveBeenCalled();
    expect((await upgrade("/ws/twilio-media/not-a-uuid", sign(`${BASE}/not-a-uuid`, OWN_TOKEN))).destroy).toHaveBeenCalled();
    expect((await upgrade(`/ws/twilio-media/${CRED_ID}/extra`, sign(`${BASE}/${CRED_ID}/extra`, OWN_TOKEN))).destroy).toHaveBeenCalled();
    expect(mediaStreams.registerConnection).not.toHaveBeenCalled();
  });

  it("a failure while authenticating (here a corrupted stored token) answers 403 and never rejects", async () => {
    prisma.organizationTwilioCredential.findUnique.mockResolvedValueOnce({ id: CRED_ID, organizationId: "org-1", accountSid: "AC1", authTokenEncrypted: "v1.broken.broken.broken", apiKeySid: null, apiKeySecretEncrypted: null } as never);
    const socket = await upgrade(`/ws/twilio-media/${CRED_ID}`, sign(`${BASE}/${CRED_ID}`, OWN_TOKEN));
    expect(socket.write).toHaveBeenCalledWith("HTTP/1.1 403 Forbidden\r\n\r\n");
    expect(socket.destroy).toHaveBeenCalled();
    expect(mediaStreams.registerConnection).not.toHaveBeenCalled();
  });
});
