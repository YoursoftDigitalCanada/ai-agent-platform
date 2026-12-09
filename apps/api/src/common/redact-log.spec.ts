import { redactLogText } from "./redact-log";

describe("redactLogText", () => {
  it("strips URLs with credentials, tokens, SIDs, emails and phone numbers", () => {
    const text = redactLogText(
      "connect https://AC" + "0123456789abcdef0123456789abcdef:s3cretTokenValue@api.twilio.com/x failed for CA0123456789abcdef0123456789abcdef token=abcd1234 to +14165551234 a@b.co",
    );
    expect(text).not.toMatch(/api\.twilio|s3cret|CA0123|abcd1234|4165551234|a@b/);
    expect(text).toContain("[url]");
    expect(text).toContain("[sid]");
  });

  it("keeps only the first line and caps the length", () => {
    expect(redactLogText("first\nsecond secret")).toBe("first");
    expect(redactLogText("x ".repeat(500), 50)).toHaveLength(50);
  });

  it("keeps the Bearer/Basic word and hides the credential", () => {
    expect(redactLogText("sent Bearer abc.def-ghi then Basic QWxhZGRpbg==")).toBe("sent Bearer [redacted] then Basic [redacted]");
  });
});
