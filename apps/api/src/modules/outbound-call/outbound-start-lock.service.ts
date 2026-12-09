import { Injectable, Logger } from "@nestjs/common";
import { PrismaService } from "../../database/prisma.service";
import { RedisService } from "../../redis/redis.service";

const LOCK_TTL_SECONDS = 30;
const ADVISORY_TX_TIMEOUT_MS = 40_000;

export type ReleaseStartLock = () => Promise<void>;

/**
 * One claim per organisation for starting an outbound call, shared by every path that dials
 * (CRM, campaigns). It makes "is a call live?" and "create the call" one atomic step.
 * Redis is used when it is up; otherwise a PostgreSQL advisory lock keyed on the organisation.
 */
@Injectable()
export class OutboundStartLockService {
  private readonly logger = new Logger(OutboundStartLockService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  /** Returns a release function, or null when another start holds the claim. Never waits. */
  async tryAcquire(organizationId: string): Promise<ReleaseStartLock | null> {
    if (this.redis.isAvailable) {
      try {
        return await this.acquireRedis(organizationId);
      } catch (error) {
        this.logger.warn(`Redis start lock failed, using the database lock: ${error instanceof Error ? error.name : "error"}`);
      }
    }
    return this.acquireAdvisory(organizationId);
  }

  private async acquireRedis(organizationId: string): Promise<ReleaseStartLock | null> {
    const key = `crm-call:start-lock:${organizationId}`;
    const token = `${process.pid}:${Date.now()}:${Math.random()}`;
    const acquired = await this.redis.cache.set(key, token, "EX", LOCK_TTL_SECONDS, "NX");
    if (acquired !== "OK") return null;
    return async () => {
      try {
        if ((await this.redis.cache.get(key)) === token) await this.redis.cache.del(key);
      } catch (error) {
        this.logger.warn(`Could not release call start lock: ${error instanceof Error ? error.name : "error"}`);
      }
    };
  }

  /** The lock lives as long as a transaction that is kept open until release. */
  private async acquireAdvisory(organizationId: string): Promise<ReleaseStartLock | null> {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let decide!: (value: boolean) => void;
    const decision = new Promise<boolean>((resolve) => (decide = resolve));
    const tx = this.prisma
      .$transaction(
        async (client) => {
          const rows = await client.$queryRaw<Array<{ locked: boolean }>>`
            SELECT pg_try_advisory_xact_lock(hashtext(${`outbound-start:${organizationId}`})) AS locked`;
          const locked = Boolean(rows[0]?.locked);
          decide(locked);
          if (locked) await released;
        },
        { timeout: ADVISORY_TX_TIMEOUT_MS, maxWait: 5000 },
      )
      .catch((error) => {
        decide(false);
        this.logger.warn(`Database start lock failed: ${error instanceof Error ? error.name : "error"}`);
      });
    if (!(await decision)) {
      release();
      await tx;
      return null;
    }
    return async () => {
      release();
      await tx;
    };
  }
}
