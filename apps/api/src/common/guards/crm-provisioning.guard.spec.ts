import { NotFoundException } from "@nestjs/common";
import { ProvisioningRateLimitService } from "../../modules/integration-provisioning/provisioning-rate-limit.service";
import { CrmProvisioningGuard, secretsMatch } from "./crm-provisioning.guard";

const SECRET = "unit-test-secret-0123456789-abcdefghijklmnop"; // a test value
const limiter = { assertAllowed: jest.fn(async () => undefined), recordFailure: jest.fn(async () => undefined) };

function guardWith(secret: string | undefined) {
  const config = { get: jest.fn(() => secret) };
  return new CrmProvisioningGuard(config as never, limiter as never);
}

function contextFor(authorization?: string | string[]) {
  const request = { headers: { authorization }, ip: "203.0.113.9" };
  return { switchToHttp: () => ({ getRequest: () => request }) } as never;
}

describe("CrmProvisioningGuard", () => {
  beforeEach(() => jest.clearAllMocks());

  it.each([undefined, "", "short", "x".repeat(31)])("answers 404 for every request while the secret is %p", async (secret) => {
    const guard = guardWith(secret);
    await expect(guard.canActivate(contextFor(`Bearer ${SECRET}`))).rejects.toBeInstanceOf(NotFoundException);
    expect(limiter.assertAllowed).not.toHaveBeenCalled();
  });

  it("accepts the exact secret and rate-limits by client address", async () => {
    await expect(guardWith(SECRET).canActivate(contextFor(`Bearer ${SECRET}`))).resolves.toBe(true);
    expect(limiter.assertAllowed).toHaveBeenCalledWith("203.0.113.9");
  });

  it.each([undefined, "", "Bearer ", "Bearer wrong", `Basic ${SECRET}`, SECRET, `Bearer ${SECRET}x`, `Bearer ${SECRET.slice(1)}`])(
    "rejects %p with 401 and the code UNAUTHORIZED",
    async (header) => {
      await expect(guardWith(SECRET).canActivate(contextFor(header))).rejects.toMatchObject({ status: 401, code: "UNAUTHORIZED" });
    },
  );

  it("counts a wrong secret on the failure counter and never a correct one", async () => {
    await guardWith(SECRET).canActivate(contextFor(`Bearer ${SECRET}`));
    expect(limiter.recordFailure).not.toHaveBeenCalled();
    await guardWith(SECRET).canActivate(contextFor("Bearer nope")).catch(() => undefined);
    expect(limiter.recordFailure).toHaveBeenCalledTimes(1);
  });

  it("does not put the secret in the error", async () => {
    const error = await guardWith(SECRET).canActivate(contextFor("Bearer nope")).catch((e) => e);
    expect(JSON.stringify(error.getResponse())).not.toContain(SECRET);
  });

  it("compares secrets of any length without throwing", () => {
    expect(secretsMatch("a", SECRET)).toBe(false);
    expect(secretsMatch(SECRET, SECRET)).toBe(true);
  });
});

describe("ProvisioningRateLimitService (no Redis)", () => {
  const redis = { isAvailable: false };

  it("allows the configured number of requests per minute, per address, then answers 429", async () => {
    process.env.CRM_PROVISIONING_RATE_LIMIT_PER_MINUTE = "3";
    try {
      const service = new ProvisioningRateLimitService(redis as never);
      const t = 1_000_000;
      for (let i = 0; i < 3; i++) await service.assertAllowed("a", t);
      await expect(service.assertAllowed("a", t)).rejects.toMatchObject({ status: 429, code: "RATE_LIMITED" });
      await expect(service.assertAllowed("b", t)).resolves.toBeUndefined();
      await expect(service.assertAllowed("a", t + 61_000)).resolves.toBeUndefined();
    } finally {
      delete process.env.CRM_PROVISIONING_RATE_LIMIT_PER_MINUTE;
    }
  });

  it("sets the expiry in the same step as the increment when Redis can run a script", async () => {
    const eval_ = jest.fn(async () => 1);
    const service = new ProvisioningRateLimitService({ isAvailable: true, rateLimitStore: { eval: eval_ } } as never);
    await service.assertAllowed("a");
    expect(eval_).toHaveBeenCalledWith(expect.stringContaining("EXPIRE"), 1, "crm-provisioning:rate:a", "60");
  });

  it("throttles wrong-secret attempts globally with its own ceiling", async () => {
    process.env.CRM_PROVISIONING_FAILURE_LIMIT_PER_MINUTE = "2";
    try {
      const service = new ProvisioningRateLimitService({ isAvailable: false } as never);
      await service.recordFailure(1);
      await service.recordFailure(1);
      await expect(service.recordFailure(1)).rejects.toMatchObject({ status: 429, code: "RATE_LIMITED" });
      await expect(service.assertAllowed("fresh", 1)).resolves.toBeUndefined();
    } finally {
      delete process.env.CRM_PROVISIONING_FAILURE_LIMIT_PER_MINUTE;
    }
  });

  it("defaults to 60 requests a minute", async () => {
    const service = new ProvisioningRateLimitService(redis as never);
    for (let i = 0; i < 60; i++) await service.assertAllowed("c", 5);
    await expect(service.assertAllowed("c", 5)).rejects.toMatchObject({ status: 429 });
  });
});
