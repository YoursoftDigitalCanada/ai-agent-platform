import { isInsideHardWindow, isValidTimezone, localHour } from "./calling-hours";

/** QA round 1: the 08:00-20:00 hard window at the boundaries, in several zones, on DST days. */
const at = (iso: string, zone: string) => isInsideHardWindow(new Date(iso), zone);

describe("QA hard calling window", () => {
  it("is inclusive at 08:00:00 and exclusive at 20:00:00 local, to the second", () => {
    // Toronto, winter (UTC-5)
    expect(at("2026-12-10T12:59:59Z", "America/Toronto")).toBe(false); // 07:59:59
    expect(at("2026-12-10T13:00:00Z", "America/Toronto")).toBe(true); // 08:00:00
    expect(at("2026-12-11T00:59:59Z", "America/Toronto")).toBe(true); // 19:59:59
    expect(at("2026-12-11T01:00:00Z", "America/Toronto")).toBe(false); // 20:00:00
  });

  it("uses the lead's zone, including half-hour and 45-minute offsets", () => {
    expect(at("2026-12-10T02:29:59Z", "Asia/Kolkata")).toBe(false); // 07:59:59
    expect(at("2026-12-10T02:30:00Z", "Asia/Kolkata")).toBe(true); // 08:00
    expect(at("2026-12-10T14:29:59Z", "Asia/Kolkata")).toBe(true); // 19:59:59
    expect(at("2026-12-10T14:30:00Z", "Asia/Kolkata")).toBe(false); // 20:00
    expect(at("2026-12-10T02:14:59Z", "Asia/Kathmandu")).toBe(false); // 07:59:59 (+5:45)
    expect(at("2026-12-10T02:15:00Z", "Asia/Kathmandu")).toBe(true);
    expect(at("2026-12-10T21:29:59Z", "America/St_Johns")).toBe(true); // 17:59:59 (-3:30)
  });

  it("follows daylight saving: spring forward (2026-03-08) and fall back (2026-11-01) in Toronto", () => {
    // After 02:00 EST jumps to 03:00 EDT, 08:00 local is 12:00Z, not 13:00Z.
    expect(at("2026-03-08T11:59:59Z", "America/Toronto")).toBe(false);
    expect(at("2026-03-08T12:00:00Z", "America/Toronto")).toBe(true);
    expect(at("2026-03-08T23:59:59Z", "America/Toronto")).toBe(true); // 19:59:59 EDT
    expect(at("2026-03-09T00:00:00Z", "America/Toronto")).toBe(false); // 20:00:00 EDT
    // Fall back: 08:00 EST is 13:00Z.
    expect(at("2026-11-01T12:59:59Z", "America/Toronto")).toBe(false);
    expect(at("2026-11-01T13:00:00Z", "America/Toronto")).toBe(true);
    expect(at("2026-11-02T00:59:59Z", "America/Toronto")).toBe(true);
    expect(at("2026-11-02T01:00:00Z", "America/Toronto")).toBe(false);
  });

  it("follows the southern hemisphere's different DST dates", () => {
    // Sydney springs forward 2026-10-04 (AEST +10 -> AEDT +11); Auckland springs forward 2026-09-27.
    expect(at("2026-10-02T21:59:59Z", "Australia/Sydney")).toBe(false); // 07:59:59 AEST (day before the change)
    expect(at("2026-10-02T22:00:00Z", "Australia/Sydney")).toBe(true); // 08:00 AEST
    expect(at("2026-10-03T20:59:59Z", "Australia/Sydney")).toBe(false); // 07:59:59 AEDT on the change day
    expect(at("2026-10-03T21:00:00Z", "Australia/Sydney")).toBe(true); // 08:00 AEDT
  });

  it("never reports hour 24 (midnight) as inside the window and handles midnight rollover", () => {
    expect(localHour(new Date("2026-12-10T05:00:00Z"), "America/Toronto")).toBe(0);
    expect(localHour(new Date("2026-12-10T05:59:59Z"), "America/Toronto")).toBe(0);
    expect(at("2026-12-10T05:00:00Z", "America/Toronto")).toBe(false);
  });

  it("is the same instant in different zones: a lead in Tokyo at night is refused while a lead in Toronto is not", () => {
    const instant = "2026-12-10T15:00:00Z";
    expect(at(instant, "America/Toronto")).toBe(true); // 10:00
    expect(at(instant, "Asia/Tokyo")).toBe(false); // 00:00 next day
    expect(at(instant, "Europe/London")).toBe(true); // 15:00
    expect(at(instant, "Pacific/Auckland")).toBe(false); // 04:00
  });

  it("validates timezone names", () => {
    expect(isValidTimezone("America/Toronto")).toBe(true);
    expect(isValidTimezone("UTC")).toBe(true);
    for (const bad of ["", "Mars/Olympus", "America/Toronto; DROP", "EST5EDT-garbage"]) expect(isValidTimezone(bad)).toBe(false);
  });
});
