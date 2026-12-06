import { Context } from '@metorial/context';
import { createError } from '@lowerdeck/error';
import { parseRedisUrl } from '@metorial/redis';
import ARL from 'async-ratelimiter';
import Redis from 'ioredis';
import { randomUUID } from 'node:crypto';

let layeredRateLimitScript = `
local window = tonumber(ARGV[1])
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local remaining = math.huge
local reset = 0
local limit = 0

for i, key in ipairs(KEYS) do
  local max = tonumber(ARGV[i + 2])
  redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)
  local available = math.max(0, max - redis.call('ZCARD', key))
  if available <= remaining then
    local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
    local expires = (tonumber(oldest[2]) or now) + window
    if available < remaining or expires > reset then
      remaining = available
      reset = expires
      limit = max
    end
  end
end

if remaining > 0 then
  for _, key in ipairs(KEYS) do
    redis.call('ZADD', key, now, ARGV[2])
    redis.call('PEXPIRE', key, window)
  end
end

return {limit, remaining, math.ceil(reset / 1000)}
`;

let error = createError({
  status: 429,
  code: 'rate_limit_exceeded',
  message: 'You have exceeded the rate limit for this instance',
  hint: 'Please wait a few minutes before trying again'
});

let layeredRateLimitError = createError({
  status: 429,
  code: 'rate_limit_exceeded',
  message: 'You have exceeded the rate limit for this request',
  hint: 'Use the Retry-After header to determine when to try again'
});

let rateLimitResponse = (
  limit: { total: number; remaining: number; reset: number },
  rateLimitError = error
) => {
  let headers: Record<string, string> = {
    'RateLimit-Limit': limit.total.toString(),
    'RateLimit-Remaining': Math.max(0, limit.remaining - 1).toString(),
    'RateLimit-Reset': limit.reset.toString()
  };

  if (!limit.remaining) {
    headers['Retry-After'] = Math.max(
      1,
      limit.reset - Math.floor(Date.now() / 1000)
    ).toString();

    return {
      allowed: false as const,
      headers,
      response: new Response(JSON.stringify(rateLimitError.toResponse()), {
        status: rateLimitError.data.status,
        headers: {
          'Content-Type': 'application/json',
          ...headers
        }
      }) as any
    };
  }

  return {
    allowed: true as const,
    headers
  };
};

export type RestRateLimiter<AuthInfo> = Pick<RateLimiter<AuthInfo>, 'check'>;

export type RateLimitBucket = { key: string; max: number };

export class LayeredRateLimiter<AuthInfo> implements RestRateLimiter<AuthInfo> {
  #redis: Redis | undefined;

  constructor(
    private redisUrl: string,
    private namespace: string,
    private durationMs: number,
    private getBuckets: (auth: AuthInfo) => [RateLimitBucket, ...RateLimitBucket[]]
  ) {}

  async check({ auth }: { auth: AuthInfo; context: Context }) {
    let buckets = this.getBuckets(auth);
    let redis = (this.#redis ??= new Redis(parseRedisUrl(this.redisUrl)));

    // Keep every bucket in this policy in one Redis slot so admission is atomic.
    let [total, remaining, reset] = (await redis.eval(
      layeredRateLimitScript,
      buckets.length,
      ...buckets.map(({ key }) => `rate-limit:{${this.namespace}}:${key}`),
      this.durationMs,
      randomUUID(),
      ...buckets.map(({ max }) => max)
    )) as [number, number, number];

    return rateLimitResponse({ total, remaining, reset }, layeredRateLimitError);
  }
}

export class RateLimiter<AuthInfo> {
  #rateLimiter: ARL | undefined;

  constructor(
    private redisUrl: string,
    private getKey: (i: { auth: AuthInfo; context: Context }) => string,
    private getMax: (i: { auth: AuthInfo; context: Context }) => number,
    private opts: { durationMs?: number } = {}
  ) {}

  #getRateLimiter() {
    this.#rateLimiter ??= new ARL({
      db: new Redis(parseRedisUrl(this.redisUrl)),
      duration: this.opts.durationMs ?? 1000 * 60 * 10
    });

    return this.#rateLimiter;
  }

  async check({ auth, context }: { auth: AuthInfo; context: Context }) {
    let limit = await this.#getRateLimiter().get({
      id: this.getKey({ auth, context }),
      max: this.getMax({ auth, context })
    });

    return rateLimitResponse(limit);
  }
}
