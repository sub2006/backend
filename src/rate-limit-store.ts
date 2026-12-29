import type { Store } from 'express-rate-limit';
import { redisClient } from './cache.js';

const incrementScript = `
local hits = redis.call('INCR', KEYS[1])
if hits == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return { hits, redis.call('PTTL', KEYS[1]) }
`;

const decrementScript = `
local hits = redis.call('DECR', KEYS[1])
if hits <= 0 then
  redis.call('DEL', KEYS[1])
end
return hits
`;

export class RedisRateLimitStore implements Store {
  private windowMs = 60_000;

  constructor(readonly prefix: string) {}

  init(options: { windowMs: number }): void {
    this.windowMs = options.windowMs;
  }

  async increment(key: string): Promise<{ totalHits: number; resetTime: Date }> {
    if (!redisClient.isReady) throw new Error('Redis is required for production rate limiting.');
    const result = await redisClient.eval(incrementScript, {
      keys: [`kyro:rate-limit:v1:${this.prefix}:${key}`],
      arguments: [String(this.windowMs)],
    });
    if (!Array.isArray(result) || result.length !== 2) {
      throw new Error('Redis returned an invalid rate-limit counter.');
    }
    const ttl = Math.max(0, Number(result[1]));
    return { totalHits: Number(result[0]), resetTime: new Date(Date.now() + ttl) };
  }

  async decrement(key: string): Promise<void> {
    if (!redisClient.isReady) throw new Error('Redis is required for production rate limiting.');
    await redisClient.eval(decrementScript, {
      keys: [`kyro:rate-limit:v1:${this.prefix}:${key}`],
      arguments: [],
    });
  }

  async resetKey(key: string): Promise<void> {
    if (!redisClient.isReady) throw new Error('Redis is required for production rate limiting.');
    await redisClient.del(`kyro:rate-limit:v1:${this.prefix}:${key}`);
  }
}
