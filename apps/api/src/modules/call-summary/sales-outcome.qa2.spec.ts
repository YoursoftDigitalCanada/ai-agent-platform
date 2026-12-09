import { leadAskedToStop, normalizeSalesOutcome, parseCallbackAt } from "./sales-outcome";

/** QA round 2: opt-out phrases both ways, callbackAt offsets and DST. */
const lead = (text: string) => `[00:03] ASSISTANT: Hello, I'm an AI assistant.\n[00:09] USER: ${text}`;

describe("QA2 opt-out phrases", () => {
  it.each([
    "Take me off your list.", "Please take my number off your list", "Do not contact me.", "Please do not contact me again",
    "Remove my number.", "Remove me from your list please", "Stop calling.", "Stop calling me!", "Please stop calling",
    "Don't call me.", "Do not call me.", "Never call me again", "Don't call this number again", "Don't ever call here",
    "Stop texting me", "Quit phoning me", "I'm on the do not call list", "No more calls, thanks. Stop calling.",
    "Sorry, not now. Please don't call me anymore.", "STOP CALLING ME", "Don't call me again, ok?",
  ])("opt-out: %s", (phrase) => {
    expect(leadAskedToStop(lead(phrase))).toBe(true);
  });

  it("R2-BUG-4: 'I said don't call.' and 'Please don't call again.' (no object after the verb) are opt-outs", () => {
    for (const phrase of ["I said don't call.", "I said don't call", "Never call."]) {
      expect([phrase, leadAskedToStop(lead(phrase))]).toEqual([phrase, true]);
    }
  });

  it.each([
    "Don't call me today, I'm busy.", "Don't call me before ten.", "Don't call me at work, call my mobile.", "Please don't call me on Friday.",
    "Call me back, don't email.", "Call me back tomorrow, don't send an email.", "Don't stop calling, I want the offer.",
    "I don't mind you calling.", "Why are you calling?", "Stop, let me think about it.", "Do not call me until next week.",
    "Call me later. Don't call my office though.", "I'd never call a competitor.", "Can you remove the setup fee?",
    "Could you take my number down and call me Monday?", "We stopped calling vendors last year but go on.",
  ])("not an opt-out: %s", (phrase) => {
    expect([phrase, leadAskedToStop(lead(phrase))]).toEqual([phrase, false]);
  });

  it("only the lead's words count", () => {
    expect(leadAskedToStop("[00:01] ASSISTANT: If you say stop calling me I will stop.\n[00:05] USER: Go on.")).toBe(false);
    expect(leadAskedToStop("[00:01] ASSISTANT: Hi\n[00:05] USER: Sure.\nStop calling me.")).toBe(true); // continuation line
    expect(leadAskedToStop("")).toBe(false);
  });

  it("a CALLBACK outcome with 'call me back, don't email' stays a callback", () => {
    const r = normalizeSalesOutcome({ salesOutcome: "CALLBACK_REQUESTED", callbackAt: "2026-12-16T10:00:00-05:00" }, { timezone: "America/Toronto", callStartedAt: new Date("2026-12-14T15:00:00Z"), transcript: lead("Call me back Wednesday at 10, don't email.") });
    expect(r.salesOutcome).toBe("CALLBACK_REQUESTED");
    expect(r.callbackAt?.toISOString()).toBe("2026-12-16T15:00:00.000Z");
  });
});

describe("QA2 callbackAt", () => {
  const start = new Date("2026-03-05T15:00:00Z");
  it("handles Z, matching and disagreeing offsets, and the DST days", () => {
    expect(parseCallbackAt("2026-03-09T13:00:00Z", "America/Toronto", start)?.toISOString()).toBe("2026-03-09T13:00:00.000Z");
    expect(parseCallbackAt("2026-03-09T09:00:00-04:00", "America/Toronto", start)?.toISOString()).toBe("2026-03-09T13:00:00.000Z");
    // Disagreeing offset (-05:00 after spring forward): 09:00 is the lead's clock time -> 13:00Z.
    expect(parseCallbackAt("2026-03-09T09:00:00-05:00", "America/Toronto", start)?.toISOString()).toBe("2026-03-09T13:00:00.000Z");
    expect(parseCallbackAt("2026-03-08T09:00:00", "America/Toronto", start)?.toISOString()).toBe("2026-03-08T13:00:00.000Z");
    const fall = new Date("2026-10-30T15:00:00Z");
    expect(parseCallbackAt("2026-11-02T09:00:00-04:00", "America/Toronto", fall)?.toISOString()).toBe("2026-11-02T14:00:00.000Z");
    expect(parseCallbackAt("2026-11-01T09:00:00-04:00", "America/Toronto", fall)?.toISOString()).toBe("2026-11-01T14:00:00.000Z");
  });
  it("a time that does not exist (spring-forward gap) or happens twice (fall-back) maps to a real instant inside the same hour of the lead's day", () => {
    const gap = parseCallbackAt("2026-03-08T02:30:00", "America/Toronto", start);
    expect(gap).not.toBeNull();
    // 02:30 does not exist; both 07:30Z (03:30 EDT) and 06:30Z (01:30 EST) are acceptable, anything else is not.
    expect(["2026-03-08T07:30:00.000Z", "2026-03-08T06:30:00.000Z"]).toContain(gap!.toISOString());
    const twice = parseCallbackAt("2026-11-01T01:30:00", "America/Toronto", new Date("2026-10-30T15:00:00Z"));
    expect(["2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z"]).toContain(twice!.toISOString());
  });
  it("R2-BUG-6: rejects impossible offsets and seconds", () => {
    for (const v of ["2026-03-09T09:00:00+99:99", "2026-03-09T09:00:00+25:00", "2026-03-09T09:00:00+05:75", "2026-03-09T09:00:60Z"]) {
      expect([v, parseCallbackAt(v, "America/Toronto", start)]).toEqual([v, null]);
    }
  });
});

describe("QA2 callbackAt clock values", () => {
  it("rejects impossible calendar and clock values", () => {
    const start = new Date("2026-03-05T15:00:00Z");
    for (const v of ["2026-02-30T09:00:00Z", "2026-03-09T24:00:00Z", "2026-03-09T09:60:00Z"]) {
      expect([v, parseCallbackAt(v, "America/Toronto", start)]).toEqual([v, null]);
    }
  });
});
