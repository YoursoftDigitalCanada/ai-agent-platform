import { formatWithOffset, leadAskedToStop, normalizeSalesOutcome, parseCallbackAt, SALES_OUTCOMES } from "./sales-outcome";

/** QA round 1: sales outcomes, the stop-calling override and callbackAt handling. */
const started = new Date("2026-12-14T15:00:00Z"); // Monday 10:00 in Toronto
const ctx = (transcript: string, timezone = "America/Toronto", callStartedAt = started) => ({ timezone, callStartedAt, transcript });

describe("QA stop-calling override", () => {
  const stopPhrases = [
    "Please stop calling me.",
    "Stop calling.",
    "Don't call me again.",
    "Do not call me again",
    "Never call me again!",
    "Take me off your list.",
    "Remove my number from your list",
    "Put me on your do not call list.",
    "I said stop calling me",
  ];
  it.each(stopPhrases)("forces DO_NOT_CALL for %s even when the model says otherwise", (phrase) => {
    const result = normalizeSalesOutcome({ salesOutcome: "NOT_INTERESTED" }, ctx(`[00:03] ASSISTANT: Hi!\n[00:09] USER: ${phrase}`));
    expect(result.salesOutcome).toBe("DO_NOT_CALL");
    expect(result.callbackAt).toBeNull();
  });

  it("overrides CALLBACK_REQUESTED and drops the callback time", () => {
    const result = normalizeSalesOutcome(
      { salesOutcome: "CALLBACK_REQUESTED", callbackAt: "2026-12-15T10:00:00-05:00" },
      ctx("[00:09] USER: Call me tomorrow. Actually no, stop calling me."),
    );
    expect(result).toEqual({ salesOutcome: "DO_NOT_CALL", callbackAt: null });
  });

  it("does not trigger on the assistant's own words", () => {
    const result = normalizeSalesOutcome({ salesOutcome: "INTERESTED" }, ctx("[00:03] ASSISTANT: I will stop calling if you wish.\n[00:09] USER: Tell me more."));
    expect(result.salesOutcome).toBe("INTERESTED");
  });

  it("P4-BUG-1: plain 'Don't call me' / 'Never call me' / 'Stop contacting me' (no 'again') are opt-outs", () => {
    for (const phrase of ["Don't call me.", "Do not call me.", "Never call me.", "Please don't call here anymore.", "Stop phoning me.", "Stop ringing me.", "Leave me alone, don't call this number again."]) {
      expect(leadAskedToStop(`[00:09] USER: ${phrase}`)).toBe(true);
    }
  });

  it("P4-BUG-2: a negated phrase ('don't stop calling', 'I wouldn't mind if you keep calling') is not an opt-out", () => {
    expect(leadAskedToStop("[00:09] USER: Please don't stop calling, I do want to hear the offer.")).toBe(false);
  });
});

describe("QA sales outcome values", () => {
  it("maps unknown or missing model values to UNCLEAR and never returns an outcome outside the list", () => {
    for (const value of [undefined, null, "", "meeting_requested", "HOT", 5, {}, ["INTERESTED"]]) {
      const result = normalizeSalesOutcome({ salesOutcome: value }, ctx("[00:01] USER: hello"));
      expect(SALES_OUTCOMES).toContain(result.salesOutcome);
      expect(result.salesOutcome).toBe("UNCLEAR");
    }
  });

  it("only keeps callbackAt for CALLBACK_REQUESTED", () => {
    for (const outcome of ["INTERESTED", "MEETING_REQUESTED", "NOT_INTERESTED", "WRONG_NUMBER", "UNCLEAR"]) {
      expect(normalizeSalesOutcome({ salesOutcome: outcome, callbackAt: "2026-12-15T10:00:00-05:00" }, ctx("[00:01] USER: hi")).callbackAt).toBeNull();
    }
  });
});

describe("QA callbackAt", () => {
  it("accepts an ISO time with offset and keeps the instant", () => {
    expect(parseCallbackAt("2026-12-18T15:00:00-05:00", "America/Toronto", started)?.toISOString()).toBe("2026-12-18T20:00:00.000Z");
  });

  it("converts a wall time without offset in the lead's zone, on a normal day and across the spring-forward day", () => {
    expect(parseCallbackAt("2026-12-18T15:00:00", "America/Toronto", started)?.toISOString()).toBe("2026-12-18T20:00:00.000Z");
    const before = new Date("2026-03-05T15:00:00Z");
    expect(parseCallbackAt("2026-03-08T09:00:00", "America/Toronto", before)?.toISOString()).toBe("2026-03-08T13:00:00.000Z"); // EDT
    expect(parseCallbackAt("2026-03-07T09:00:00", "America/Toronto", before)?.toISOString()).toBe("2026-03-07T14:00:00.000Z"); // EST
  });

  it("converts across the fall-back day and for half-hour zones", () => {
    const before = new Date("2026-10-30T15:00:00Z");
    expect(parseCallbackAt("2026-11-01T09:00:00", "America/Toronto", before)?.toISOString()).toBe("2026-11-01T14:00:00.000Z"); // EST again
    expect(parseCallbackAt("2026-12-18T15:00:00", "Asia/Kolkata", started)?.toISOString()).toBe("2026-12-18T09:30:00.000Z");
    expect(parseCallbackAt("2026-12-18T15:00:00", "Australia/Adelaide", started)?.toISOString()).toBe("2026-12-18T04:30:00.000Z");
  });

  it("rejects times in the past, too close to the call, or more than 180 days away", () => {
    expect(parseCallbackAt("2026-12-14T09:00:00-05:00", "America/Toronto", started)).toBeNull();
    expect(parseCallbackAt("2026-12-14T10:02:00-05:00", "America/Toronto", started)).toBeNull();
    expect(parseCallbackAt("2027-12-14T10:00:00-05:00", "America/Toronto", started)).toBeNull();
  });

  it("rejects garbage", () => {
    for (const value of [null, undefined, 42, "", "tomorrow at 3", "Friday", "2026-13-01T10:00:00", "2026-12-18T25:00:00", "2026-12-18"]) {
      expect(parseCallbackAt(value, "America/Toronto", started)).toBeNull();
    }
  });

  it("P4-BUG-4: rejects a calendar date that does not exist instead of rolling it into the next month", () => {
    expect(parseCallbackAt("2027-02-30T10:00:00-05:00", "America/Toronto", started)).toBeNull();
    expect(parseCallbackAt("2027-04-31T10:00:00", "America/Toronto", started)).toBeNull();
  });

  it("formats an instant with the lead zone's offset, including DST days and half-hour zones", () => {
    expect(formatWithOffset(new Date("2026-12-18T20:00:00Z"), "America/Toronto")).toBe("2026-12-18T15:00:00-05:00");
    expect(formatWithOffset(new Date("2026-03-08T13:00:00Z"), "America/Toronto")).toBe("2026-03-08T09:00:00-04:00");
    expect(formatWithOffset(new Date("2026-03-08T06:59:00Z"), "America/Toronto")).toBe("2026-03-08T01:59:00-05:00");
    expect(formatWithOffset(new Date("2026-12-18T09:30:00Z"), "Asia/Kolkata")).toBe("2026-12-18T15:00:00+05:30");
    expect(formatWithOffset(new Date("2026-12-18T12:00:00Z"), "America/St_Johns")).toBe("2026-12-18T08:30:00-03:30");
  });

  it("P4-BUG-5: a stated offset that disagrees with the lead's zone on that date is corrected to the zone's wall time", () => {
    // The prompt example shows -05:00, which is wrong in summer. Toronto on 2026-07-10 is -04:00,
    // so "15:00:00-05:00" can only mean 3pm local; the stored instant must be 3pm Toronto = 19:00Z.
    const summerCall = new Date("2026-07-06T15:00:00Z");
    expect(parseCallbackAt("2026-07-10T15:00:00-05:00", "America/Toronto", summerCall)?.toISOString()).toBe("2026-07-10T19:00:00.000Z");
  });
});
