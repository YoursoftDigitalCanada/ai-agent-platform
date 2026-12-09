import { Injectable, Logger } from "@nestjs/common";
import { RedisService } from "../../redis/redis.service";
import { ProvisioningError } from "./provisioning-errors";

const WINDOW_SECONDS = 60;
const DEFAULT_MAX_REQUESTS_PER_WINDOW = 60;
/** Wrong-secret attempts from everywhere together. High on purpose: it only stops a flood, and is never charged to a correct caller. */
const DEFAULT_MAX_FAILURES_PER_WINDOW = 600;
const INCREMENT_WITH_EXPIRY = "local c = redis.call('INCR', KEYS[1]) if c == 1 or redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end return c";

/**
 * Fixed-window counters for the provisioning routes. Redis is used when it is up (shared between API processes),
 * otherwise a per-process counter. Increment and expiry are one atomic step, so a counter can never outlive its window.
 */
@Injectable()
export class ProvisioningRateLimitService {
  private readonly logger = new Logger(ProvisioningRateLimitService.name);
  private readonly local = new Map<string, { count: number; resetsAt: number }>();

  constructor(private readonly redis: RedisService) {}

  /** Requests per client address, as the server sees it (X-Forwarded-For is never trusted here). */
  async assertAllowed(clientAddress: string, now: number = Date.now()): Promise<void> {
    const count = await this.increment(`crm-provisioning:rate:${clientAddress || "unknown"}`, now);
    if (count > maxRequests()) {
      throw new ProvisioningError("RATE_LIMITED", "Too many provisioning requests. Try again in a minute.");
    }
  }

  /** Wrong-secret attempts are counted on their own, across all addresses. Returns normally while under the ceiling. */
  async recordFailure(now: number = Date.now()): Promise<void> {
    const count = await this.increment("crm-provisioning:failures", now);
    if (count > maxFailures()) {
      throw new ProvisioningError("RATE_LIMITED", "Too many failed attempts. Try again in a minute.");
    }
  }

  private async increment(key: string, now: number): Promise<number> {
    if (this.redis.isAvailable) {
      try {
        return await this.incrementRedis(key);
      } catch (error) {
        this.logger.warn(`Redis rate limit failed, using the local counter: ${error instanceof Error ? error.name : "error"}`);
      }
    }
    if (this.local.size > 5000) {
      for (const [entryKey, entry] of this.local) if (entry.resetsAt <= now) this.local.delete(entryKey);
    }
    const entry = this.local.get(key);
    if (!entry || entry.resetsAt <= now) {
      this.local.set(key, { count: 1, resetsAt: now + WINDOW_SECONDS * 1000 });
      return 1;
    }
    entry.count += 1;
    return entry.count;
  }

  private async incrementRedis(key: string): Promise<number> {
    const store = this.redis.rateLimitStore;
    if (typeof store.eval === "function") {
      return Number(await store.eval(INCREMENT_WITH_EXPIRY, 1, key, String(WINDOW_SECONDS)));
    }
    // A client without scripting: increment, then set the expiry, retrying once; if it still fails the key is removed.
    const count = await store.incr(key);
    if (count === 1) {
      try {
        await store.expire(key, WINDOW_SECONDS);
      } catch {
        try {
          await store.expire(key, WINDOW_SECONDS);
        } catch (error) {
          await store.del?.(key).catch(() => undefined);
          throw error;
        }
      }
    }
    return count;
  }
}

/** CRM_PROVISIONING_RATE_LIMIT_PER_MINUTE overrides the default of 60 requests a minute per client address. */
function maxRequests(): number {
  const configured = Number(process.env.CRM_PROVISIONING_RATE_LIMIT_PER_MINUTE);
  return Number.isInteger(configured) && configured >= 1 ? configured : DEFAULT_MAX_REQUESTS_PER_WINDOW;
}

/** CRM_PROVISIONING_FAILURE_LIMIT_PER_MINUTE overrides the global ceiling of 600 wrong-secret attempts a minute. */
function maxFailures(): number {
  const configured = Number(process.env.CRM_PROVISIONING_FAILURE_LIMIT_PER_MINUTE);
  return Number.isInteger(configured) && configured >= 1 ? configured : DEFAULT_MAX_FAILURES_PER_WINDOW;
}
