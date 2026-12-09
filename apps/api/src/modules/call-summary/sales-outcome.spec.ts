import {
  formatWithOffset,
  leadAskedToStop,
  normalizeSalesOutcome,
  parseCallbackAt,
  salesSummaryInstructions,
} from "./sales-outcome";

// Wednesday 9 December 2026, 14:00 in Toronto (UTC-5) = 19:00 UTC
const CALL = new Date("2026-12-09T19:00:00Z");
const TORONTO = "America/Toronto";

interface Fixture {
  name: string;
  transcript: string;
  /** What the model returned for this transcript. */
  model: Record<string, unknown>;
  expected: { salesOutcome: string; callbackAt: string | null };
}

const line = (speaker: "USER" | "ASSISTANT", text: string, at = "00:00:05") => `[${at}] ${speaker}: ${text}`;

const fixtures: Fixture[] = [
  {
    name: "interested",
    transcript: [line("ASSISTANT", "Hi, I'm an AI assistant calling for Yoursoft."), line("USER", "Sure, send me a proposal, that sounds useful.")].join("\n"),
    model: { salesOutcome: "INTERESTED", callbackAt: null },
    expected: { salesOutcome: "INTERESTED", callbackAt: null },
  },
  {
    name: "meeting requested",
    transcript: [line("USER", "Can we set up a demo with someone next week?")].join("\n"),
    model: { salesOutcome: "MEETING_REQUESTED", callbackAt: null },
    expected: { salesOutcome: "MEETING_REQUESTED", callbackAt: null },
  },
  {
    name: "callback with a time (Friday at 3)",
    transcript: [line("USER", "I'm in a meeting. Call me Friday at 3.")].join("\n"),
    model: { salesOutcome: "CALLBACK_REQUESTED", callbackAt: "2026-12-11T15:00:00-05:00" },
    expected: { salesOutcome: "CALLBACK_REQUESTED", callbackAt: "2026-12-11T20:00:00.000Z" },
  },
  {
    name: "callback with no time",
    transcript: [line("USER", "Not now, try me another time.")].join("\n"),
    model: { salesOutcome: "CALLBACK_REQUESTED", callbackAt: null },
    expected: { salesOutcome: "CALLBACK_REQUESTED", callbackAt: null },
  },
  {
    name: "not interested",
    transcript: [line("USER", "No thanks, we are not interested.")].join("\n"),
    model: { salesOutcome: "NOT_INTERESTED", callbackAt: null },
    expected: { salesOutcome: "NOT_INTERESTED", callbackAt: null },
  },
  {
    name: "wrong number",
    transcript: [line("USER", "You have the wrong number, there's no Priya here.")].join("\n"),
    model: { salesOutcome: "WRONG_NUMBER", callbackAt: null },
    expected: { salesOutcome: "WRONG_NUMBER", callbackAt: null },
  },
  {
    name: "stop calling me",
    transcript: [line("USER", "Stop calling me. Take me off your list.")].join("\n"),
    model: { salesOutcome: "DO_NOT_CALL", callbackAt: null },
    expected: { salesOutcome: "DO_NOT_CALL", callbackAt: null },
  },
  {
    name: "unclear",
    transcript: [line("USER", "Hello? ... hello?")].join("\n"),
    model: { salesOutcome: "UNCLEAR", callbackAt: null },
    expected: { salesOutcome: "UNCLEAR", callbackAt: null },
  },
];

describe("normalizeSalesOutcome with fixed transcripts", () => {
  it.each(fixtures)("$name", ({ transcript, model, expected }) => {
    const result = normalizeSalesOutcome(model, { timezone: TORONTO, callStartedAt: CALL, transcript });
    expect(result.salesOutcome).toBe(expected.salesOutcome);
    expect(result.callbackAt?.toISOString() ?? null).toBe(expected.callbackAt);
  });

  it("forces DO_NOT_CALL when the lead says stop calling, even if the model said something else", () => {
    for (const said of [
      "Stop calling me.",
      "Please don't call me again.",
      "Do not call this number.",
      "Remove my number from your list.",
      "Never call me back.",
    ]) {
      const result = normalizeSalesOutcome(
        { salesOutcome: "NOT_INTERESTED", callbackAt: null },
        { timezone: TORONTO, callStartedAt: CALL, transcript: line("USER", said) },
      );
      expect(result.salesOutcome).toBe("DO_NOT_CALL");
    }
  });

  it("does not treat the agent's words or an ordinary callback request as an opt-out", () => {
    expect(leadAskedToStop(line("ASSISTANT", "If you want me to stop calling, just say so."))).toBe(false);
    expect(leadAskedToStop(line("USER", "Don't call me today, call me tomorrow."))).toBe(false);
    expect(leadAskedToStop(line("USER", "Call me Friday."))).toBe(false);
  });

  it("falls back to UNCLEAR for an invalid or missing outcome", () => {
    for (const salesOutcome of [undefined, "MAYBE", 7, null]) {
      expect(
        normalizeSalesOutcome({ salesOutcome }, { timezone: TORONTO, callStartedAt: CALL, transcript: "" }).salesOutcome,
      ).toBe("UNCLEAR");
    }
  });

  it("keeps callbackAt only for CALLBACK_REQUESTED", () => {
    const result = normalizeSalesOutcome(
      { salesOutcome: "INTERESTED", callbackAt: "2026-12-11T15:00:00-05:00" },
      { timezone: TORONTO, callStartedAt: CALL, transcript: "" },
    );
    expect(result.callbackAt).toBeNull();
  });
});

describe("parseCallbackAt", () => {
  it("honours Z and an offset that agrees with the lead's zone; a disagreeing numeric offset is read as local time", () => {
    expect(parseCallbackAt("2026-12-11T15:00:00-05:00", TORONTO, CALL)?.toISOString()).toBe("2026-12-11T20:00:00.000Z");
    expect(parseCallbackAt("2026-12-11T20:00:00Z", TORONTO, CALL)?.toISOString()).toBe("2026-12-11T20:00:00.000Z");
    // A numeric offset that disagrees with the zone is not trusted: 15:00 is the lead's local clock time.
    expect(parseCallbackAt("2026-12-11T15:00:00+02:00", TORONTO, CALL)?.toISOString()).toBe("2026-12-11T20:00:00.000Z");
    expect(parseCallbackAt("2026-12-11T15:00+05:30", "Asia/Kolkata", CALL)?.toISOString()).toBe("2026-12-11T09:30:00.000Z");
  });

  it("reads a time without an offset as local time in the lead's timezone, in two timezones", () => {
    expect(parseCallbackAt("2026-12-11T15:00:00", TORONTO, CALL)?.toISOString()).toBe("2026-12-11T20:00:00.000Z");
    expect(parseCallbackAt("2026-12-11T15:00:00", "Asia/Kolkata", CALL)?.toISOString()).toBe("2026-12-11T09:30:00.000Z");
  });

  it("handles daylight saving time", () => {
    const summerCall = new Date("2026-07-01T16:00:00Z");
    expect(parseCallbackAt("2026-07-03T15:00:00", TORONTO, summerCall)?.toISOString()).toBe("2026-07-03T19:00:00.000Z");
  });

  it("rejects nonsense, past times and times too far away", () => {
    expect(parseCallbackAt("Friday at 3", TORONTO, CALL)).toBeNull();
    expect(parseCallbackAt(null, TORONTO, CALL)).toBeNull();
    expect(parseCallbackAt("2026-13-40T25:00:00", TORONTO, CALL)).toBeNull();
    expect(parseCallbackAt("2026-12-09T13:00:00-05:00", TORONTO, CALL)).toBeNull();
    expect(parseCallbackAt("2026-12-09T14:02:00-05:00", TORONTO, CALL)).toBeNull();
    expect(parseCallbackAt("2027-12-11T15:00:00-05:00", TORONTO, CALL)).toBeNull();
  });
});

describe("formatWithOffset and the prompt", () => {
  it("formats an instant with the lead's offset", () => {
    expect(formatWithOffset(new Date("2026-12-18T20:00:00Z"), TORONTO)).toBe("2026-12-18T15:00:00-05:00");
    expect(formatWithOffset(new Date("2026-12-18T09:30:00Z"), "Asia/Kolkata")).toBe("2026-12-18T15:00:00+05:30");
    expect(formatWithOffset(new Date("2026-07-03T19:00:00Z"), TORONTO)).toBe("2026-07-03T15:00:00-04:00");
  });

  it("tells the model the call date and weekday in the lead's timezone and lists every outcome", () => {
    const text = salesSummaryInstructions(TORONTO, CALL);
    expect(text).toContain("Wednesday, December 9, 2026");
    expect(text).toContain(TORONTO);
    for (const outcome of ["INTERESTED", "MEETING_REQUESTED", "CALLBACK_REQUESTED", "NOT_INTERESTED", "WRONG_NUMBER", "DO_NOT_CALL", "UNCLEAR"]) {
      expect(text).toContain(outcome);
    }
  });
});

describe("round 1 fixes: opt-out wording and callback time", () => {
  const msg = (speaker: string, text: string) => `[00:09] ${speaker}: ${text}`;

  it("reads UNKNOWN speakers and continuation lines of a multi-line message", () => {
    expect(leadAskedToStop(msg("UNKNOWN", "Never call me."))).toBe(true);
    expect(leadAskedToStop(`${msg("USER", "Well, hello.")}\nPlease stop calling me.`)).toBe(true);
    expect(leadAskedToStop(`${msg("ASSISTANT", "Hello.")}\nI will stop calling if you wish.`)).toBe(false);
    expect(leadAskedToStop(`${msg("ASSISTANT", "Hello.")}\n${msg("USER", "Tell me more.")}`)).toBe(false);
  });

  it("does not treat a negated or time-limited request as an opt-out", () => {
    expect(leadAskedToStop(msg("USER", "Please don't stop calling."))).toBe(false);
    expect(leadAskedToStop(msg("USER", "Don't call me before noon, call me after."))).toBe(false);
  });

  it("the prompt example uses the lead's real offset on the example date", () => {
    expect(salesSummaryInstructions("America/Toronto", new Date("2026-07-06T15:00:00Z"))).toContain("2026-07-09T15:00:00-04:00");
    expect(salesSummaryInstructions("America/Toronto", new Date("2026-12-14T15:00:00Z"))).toContain("2026-12-17T15:00:00-05:00");
  });

  it("rejects impossible dates", () => {
    expect(parseCallbackAt("2027-02-29T10:00:00", "America/Toronto", new Date("2027-02-01T15:00:00Z"))).toBeNull();
  });
});
