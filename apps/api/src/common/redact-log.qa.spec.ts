import { redactLogText } from "./redact-log";

describe("redactLogText on realistic errors (QA)", () => {
  const sid = `AC${"0123456789abcdef".repeat(2)}`;
  const jwt =
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwib3JnIjoiYWNtZSIsImlhdCI6MTUxNjIzOTAyMn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
  const cases: Array<[string, string, string[]]> = [
    ["prisma connection url", "Error: Can't reach database server at `postgresql://app:Sup3rS3cret!@db.internal:5432/zodo?schema=public`", ["Sup3rS3cret", "app:"]],
    ["pg error with url", "connect ECONNREFUSED postgres://zodo:hunter2@10.0.0.5:5432/zodo", ["hunter2"]],
    ["twilio url with basic auth", `request to https://${sid}:0123456789abcdef0123456789abcdef@api.twilio.com/2010-04-01/Accounts failed`, ["0123456789abcdef0123456789abcdef", sid]],
    ["authorization header", `Request failed with header Authorization: Basic ${Buffer.from(`${sid}:tok`).toString("base64")}`, [Buffer.from(`${sid}:tok`).toString("base64")]],
    ["bearer jwt", `jwt rejected: Bearer ${jwt}`, [jwt, jwt.split(".")[1], jwt.split(".")[2]]],
    ["bare jwt", `invalid token ${jwt} for user`, [jwt.split(".")[0], jwt.split(".")[1], jwt.split(".")[2]]],
    ["key=value", "config password=hunter2 token=abc123 apiKey: sk-live-abcdefghijkl", ["hunter2", "abc123", "abcdefghijkl"]],
    ["email and phone", "failed for priya@example.com calling +14165551234", ["priya@example.com", "14165551234"]],
    ["multi line", "first line ok\nsecond line postgresql://u:p4ss@h/db", ["p4ss"]],
    ["twilio auth token alone", "bad token 0123456789abcdef0123456789abcdef", ["0123456789abcdef0123456789abcdef"]],
  ];
  it.each(cases)("%s", (_name, input, secrets) => {
    const out = redactLogText(input);
    for (const secret of secrets) expect(out).not.toContain(secret);
    expect(out.length).toBeLessThanOrEqual(300);
    expect(out).not.toContain("\n");
  });
});
