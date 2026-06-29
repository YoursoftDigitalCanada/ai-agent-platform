import { Injectable } from "@nestjs/common";
import { createHash } from "node:crypto";
import { RedisService } from "../../../redis/redis.service";

const CACHE_TTL_SECONDS = 300;

@Injectable()
export class PromptCacheService {
  constructor(private readonly redis: RedisService) {}

  key(parts: string[]) {
    const hash = createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 24);
    return `prompt-engine:v1:${hash}`;
  }

  async get(key: string) {
    if (!this.redis.isAvailable) return null;
    return this.redis.cache.get(key).catch(() => null);
  }

  async set(key: string, value: string) {
    if (!this.redis.isAvailable) return;
    await this.redis.cache.set(key, value, "EX", CACHE_TTL_SECONDS).catch(() => undefined);
  }
}

