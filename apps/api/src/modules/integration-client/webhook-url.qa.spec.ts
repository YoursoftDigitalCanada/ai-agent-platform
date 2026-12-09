import { validateWebhookUrl } from "./webhook-url";

/** QA round 1: webhook URL validation (SSRF) in production mode. */
describe("QA validateWebhookUrl in production", () => {
  const rejected = (url: string) => expect(() => validateWebhookUrl(url, true)).toThrow();
  const accepted = (url: string) => expect(() => validateWebhookUrl(url, true)).not.toThrow();

  it("rejects the usual private and loopback spellings", () => {
    [
      "https://localhost/hook",
      "https://127.0.0.1/hook",
      "https://127.1/hook",
      "https://2130706433/hook",
      "https://0x7f.0.0.1/hook",
      "https://[::1]/hook",
      "https://[::ffff:127.0.0.1]/hook",
      "https://[::ffff:7f00:1]/hook",
      "https://10.0.0.5/hook",
      "https://172.16.0.1/hook",
      "https://192.168.1.1/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://metadata.google.internal/x",
      "https://[fd00::1]/hook",
      "https://[fe80::1]/hook",
      "https://0.0.0.0/hook",
      "http://crm.example.com/hook",
      "https://user:pass@crm.example.com/hook",
    ].forEach(rejected);
  });

  it("accepts a normal public https URL", () => {
    accepted("https://sales.example.com/api/v1/public/ai-rep/voice-events");
  });

  it("P1-BUG-1: rejects a fully-qualified (trailing dot) local host name", () => {
    // "localhost." resolves to loopback exactly like "localhost".
    ["https://localhost./hook", "https://foo.localhost./hook", "https://metadata.google.internal./x", "https://printer.local./x"].forEach(rejected);
  });

  it("P1-BUG-2: rejects reserved ranges that are not publicly routable (benchmarking, IETF protocol, multicast, reserved)", () => {
    [
      "https://198.18.0.1/hook",
      "https://198.19.255.254/hook",
      "https://192.0.0.8/hook",
      "https://224.0.0.1/hook",
      "https://240.0.0.1/hook",
      "https://255.255.255.255/hook",
    ].forEach(rejected);
  });

  it("P1-BUG-3: rejects IPv6 forms that embed an IPv4 address (NAT64 and 6to4 of a private address)", () => {
    ["https://[64:ff9b::7f00:1]/hook", "https://[2002:7f00:1::]/hook", "https://[64:ff9b::a00:5]/hook"].forEach(rejected);
  });
});
