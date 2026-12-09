import { Injectable, Logger } from "@nestjs/common";
import { RedisService } from "../../redis/redis.service";
import { ProvisioningError } from "./provisioning-errors";

const WINDOW_SECONDS = 60;
const DEFAULT_MAX_REQUESTS_PER_WINDOW = 60;

/**
 * A fixed-window request counter per client address for the provisioning routes.
 * Redis is used when it is up (shared between API processes); otherwise a per-process counter.
 */
@Injectable()
export class ProvisioningRateLimitService {
  private readonly logger = new Logger(ProvisioningRateLimitService.name);
  private readonly local = new Map<string, { count: number; resetsAt: number }>();

  constructor(private readonly redis: RedisService) {}

  async assertAllowed(clientAddress: string, now: number = Date.now()): Promise<void> {
    const count = await this.increment(`crm-provisioning:rate:${clientAddress || "unknown"}`, now);
    if (count > maxRequests()) {
      throw new ProvisioningError("RATE_LIMITED", "Too many provisioning requests. Try again in a minute.");
    }
  }

  private async increment(key: string, now: number): Promise<number> {
    if (this.redis.isAvailable) {
      try {
        const count = await this.redis.rateLimitStore.incr(key);
        if (count === 1) await this.redis.rateLimitStore.expire(key, WINDOW_SECONDS);
        return count;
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
}

/** CRM_PROVISIONING_RATE_LIMIT_PER_MINUTE overrides the default of 60 requests a minute per client address. */
function maxRequests(): number {
  const configured = Number(process.env.CRM_PROVISIONING_RATE_LIMIT_PER_MINUTE);
  return Number.isInteger(configured) && configured >= 1 ? configured : DEFAULT_MAX_REQUESTS_PER_WINDOW;
}
