import { leadAskedToStop, parseCallbackAt } from "./sales-outcome";

/** QA round 3: bare opt-outs against ordinary sentences, impossible offsets. */
const lead = (text: string) => `[00:03] ASSISTANT: Hi, AI assistant here.\n[00:09] USER: ${text}`;

describe("QA3 opt-outs without an object", () => {
  it.each(["I said don't call.", "Don't call.", "Never call.", "Please don't call!", "Do not call, please.", "no more call", "Just don't call"])("opt-out: %s", (p) => {
    expect([p, leadAskedToStop(lead(p))]).toEqual([p, true]);
  });
  it.each([
    "Give me a call.", "I missed your call.", "You can call.", "Feel free to call.", "Please call.", "Call me back.", "Who is this? Why the call.",
    "I'd rather you call.", "Sure, call.", "Yes, you may call tomorrow.", "Don't call me before noon.", "Don't call on Mondays.",
    "I don't usually take a call.", "Can I call you back?", "Please don't call my office, call my mobile.", "We never miss a call.",
    "If you call later I will be free.", "Do not hesitate to call.",
  ])("not an opt-out: %s", (p) => {
    expect([p, leadAskedToStop(lead(p))]).toEqual([p, false]);
  });
});

describe("QA3 callbackAt offsets", () => {
  const start = new Date("2026-03-05T15:00:00Z");
  it("rejects impossible offsets and seconds, accepts the real extremes", () => {
    for (const v of ["2026-03-09T09:00:00+99:99", "2026-03-09T09:00:00+25:00", "2026-03-09T09:00:00-15:00", "2026-03-09T09:00:00+05:75", "2026-03-09T09:00:60Z", "2026-03-09T09:00:00+1400x"]) {
      expect([v, parseCallbackAt(v, "America/Toronto", start)]).toEqual([v, null]);
    }
    expect(parseCallbackAt("2026-03-09T09:00:00-04:00", "America/Toronto", start)?.toISOString()).toBe("2026-03-09T13:00:00.000Z");
    expect(parseCallbackAt("2026-03-09T09:00:00-0400", "America/Toronto", start)?.toISOString()).toBe("2026-03-09T13:00:00.000Z");
    expect(parseCallbackAt("2026-03-09T09:00:00+14:00", "Pacific/Kiritimati", start)).not.toBeNull();
    expect(parseCallbackAt("2026-03-09T09:00:00-12:00", "America/Toronto", start)).not.toBeNull();
  });
});
