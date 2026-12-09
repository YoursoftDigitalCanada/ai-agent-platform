/**
 * QA round 1 (platform): the provisioning rate limiter against a flaky Redis.
 * PROV-BUG-10 asserts the correct behaviour and is expected to FAIL until fixed.
 */
import { ProvisioningRateLimitService } from "./provisioning-rate-limit.service";

describe("QA ProvisioningRateLimitService", () => {
  const previous = process.env.CRM_PROVISIONING_RATE_LIMIT_PER_MINUTE;
  afterEach(() => {
    if (previous === undefined) delete process.env.CRM_PROVISIONING_RATE_LIMIT_PER_MINUTE;
    else process.env.CRM_PROVISIONING_RATE_LIMIT_PER_MINUTE = previous;
  });

  function fakeRedis() {
    const store = new Map<string, { count: number; ttl: number | null }>();
    let failNextExpire = false;
    const redis = {
      isAvailable: true,
      rateLimitStore: {
        incr: jest.fn(async (key: string) => {
          const row = store.get(key) ?? { count: 0, ttl: null };
          row.count += 1;
          store.set(key, row);
          return row.count;
        }),
        expire: jest.fn(async (key: string, seconds: number) => {
          if (failNextExpire) {
            failNextExpire = false;
            throw new Error("connection reset");
          }
          store.get(key)!.ttl = seconds;
          return 1;
        }),
      },
    };
    return { redis, store, failExpireOnce: () => (failNextExpire = true) };
  }

  it("PROV-BUG-10: a Redis failure between INCR and EXPIRE must not leave a counter without an expiry (permanent 429 for that address)", async () => {
    process.env.CRM_PROVISIONING_RATE_LIMIT_PER_MINUTE = "3";
    const { redis, store, failExpireOnce } = fakeRedis();
    const limiter = new ProvisioningRateLimitService(redis as never);
    failExpireOnce();
    await limiter.assertAllowed("198.51.100.7"); // first request of the window: INCR works, EXPIRE fails
    const key = [...store.keys()][0];
    // Every key that exists in Redis must carry a time-to-live, otherwise the address is locked out for good.
    expect(store.get(key)!.ttl).not.toBeNull();
  });

  it("counts per address, resets after the window on the local fallback, and answers RATE_LIMITED with 429", async () => {
    process.env.CRM_PROVISIONING_RATE_LIMIT_PER_MINUTE = "2";
    const limiter = new ProvisioningRateLimitService({ isAvailable: false } as never);
    const t0 = 1_000_000;
    await limiter.assertAllowed("a", t0);
    await limiter.assertAllowed("a", t0 + 1);
    await expect(limiter.assertAllowed("a", t0 + 2)).rejects.toMatchObject({ code: "RATE_LIMITED", status: 429 });
    await limiter.assertAllowed("b", t0 + 2);
    await limiter.assertAllowed("a", t0 + 61_000);
  });
});
