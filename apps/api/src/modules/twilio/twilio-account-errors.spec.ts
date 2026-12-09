import { accountProblemMessage, classifyTwilioFailure, cleanTwilioText, destinationProblemMessage, maskSid } from "./twilio-account-errors";

describe("Twilio failure classification", () => {
  it("treats authentication, suspension, funds and number problems as the owner's account problem", () => {
    expect(classifyTwilioFailure(401, 20003, "Authenticate")).toBe("ACCOUNT");
    expect(classifyTwilioFailure(403, 20005, "Account not active")).toBe("ACCOUNT");
    expect(classifyTwilioFailure(402, null, null)).toBe("ACCOUNT");
    expect(classifyTwilioFailure(400, 21606, "The From phone number is not owned")).toBe("ACCOUNT");
    expect(classifyTwilioFailure(400, 21212, "Invalid From")).toBe("ACCOUNT");
    expect(classifyTwilioFailure(400, null, "Account has insufficient funds")).toBe("ACCOUNT");
  });

  it("never mistakes a Twilio outage or a bad request for an account problem", () => {
    expect(classifyTwilioFailure(500, null, "Internal error")).toBe("UNAVAILABLE");
    expect(classifyTwilioFailure(503, 20003, "Authenticate")).toBe("UNAVAILABLE");
    expect(classifyTwilioFailure(429, null, "Too many requests")).toBe("UNAVAILABLE");
    expect(classifyTwilioFailure(400, 21211, "Invalid 'To' phone number")).toBe("REQUEST");
  });

  it("writes one clean sentence and never repeats raw provider text for known problems", () => {
    expect(accountProblemMessage(401, 20003, "Authenticate")).toMatch(/credentials/i);
    expect(accountProblemMessage(403, 20005, "Account suspended")).toMatch(/not active/i);
    expect(accountProblemMessage(402, null, "insufficient funds")).toMatch(/insufficient funds/i);
    expect(accountProblemMessage(400, 21606, "x")).toMatch(/released|not available/i);
  });

  it("flattens to one line and removes token-like and SID-like strings", () => {
    const token = "0123456789abcdef0123456789abcdef";
    const sid = `AC${token}`;
    const cleaned = cleanTwilioText(`bad\n\tstuff ${sid} and ${token}\u2028end`);
    expect(cleaned).toBe("bad stuff AC...cdef and [redacted] end");
    expect(cleaned).not.toContain(token);
    expect(cleanTwilioText("x".repeat(1000)).length).toBe(300);
    expect(cleanTwilioText(null)).toBe("");
  });

  it("masks a SID to its prefix and last four characters", () => {
    expect(maskSid(`AC${"1".repeat(28)}abcd`)).toBe("AC...abcd");
    expect(maskSid(null)).toBeNull();
  });

  it("treats errors about one destination as that call's problem, never the account's", () => {
    for (const [status, code] of [[400, 21219], [400, 21608], [400, 21215], [400, 21216], [403, 21408]] as const) {
      expect(classifyTwilioFailure(status, code, "anything about the account")).toBe("DESTINATION");
    }
    expect(destinationProblemMessage(21219)).toMatch(/verified/);
    expect(destinationProblemMessage(21215)).toMatch(/geographic/);
  });

  it("an unknown 403 without an account-level code or text is a per-call failure", () => {
    expect(classifyTwilioFailure(403, null, "Forbidden")).toBe("REQUEST");
    expect(classifyTwilioFailure(403, 99999, "Not allowed")).toBe("REQUEST");
    expect(classifyTwilioFailure(403, null, "Account is not active")).toBe("ACCOUNT");
  });
});
