import { safeSingleLine } from "./sales-call-prompt";

/** QA round 3: combining marks stay, control / bidi / bracket characters stay out. */
describe("QA3 safeSingleLine", () => {
  it("keeps Indic, Thai, Arabic and decomposed names intact", () => {
    for (const name of ["Priya शाह", "अरुण कुमार", "அருண் குமார்", "สมชาย ใจดี", "محمد", "José", "ਗੁਰਪ੍ਰੀਤ ਸਿੰਘ"]) {
      expect([name, safeSingleLine(name)]).toEqual([name, name.normalize("NFKC")]);
    }
  });
  it("still removes controls, bidi marks, zero-width characters and brackets, even next to combining marks", () => {
    const hostile = ["\u200d", "\u202e", "\u2028", "\u2029", "\u0000", "\u200b", "\u2066", "\u2069", "<", ">", "\n", "\r", "\u007f"];
    const out = safeSingleLine(`\u0936\u093e${hostile.join("\u0301")}\u0939 <b>x</b>`);
    for (const ch of hostile) expect(out).not.toContain(ch);
    expect(out.length).toBeLessThanOrEqual(60);
  });
  it("a lone combining mark run cannot be used to build a very long value", () => {
    expect(safeSingleLine("́".repeat(10000)).length).toBeLessThanOrEqual(60);
    expect(safeSingleLine("a" + "́".repeat(10000)).length).toBeLessThanOrEqual(60);
  });
});
