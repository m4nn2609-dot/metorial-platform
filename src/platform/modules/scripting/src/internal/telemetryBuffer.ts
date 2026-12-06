import { getSentry } from '@lowerdeck/sentry';
import type { ExecutionMetrics } from '@metorial/secure-scripting';
import { randomBytes } from 'node:crypto';
import {
  SCRIPT_ERROR_OVERFLOW_HASH,
  SCRIPT_MAX_ERROR_HASHES_PER_SNIPPET_PER_BUCKET
} from '../constants';
import {
  buildErrorSample,
  buildOverflowErrorSample,
  computeErrorHash,
  floorToUsageBucket
} from '../lib/bucket';
import type { ScriptExecutionError } from '../lib/types';

let BUCKET_TTL_SECONDS = 24 * 60 * 60;
let CLAIMED_TTL_SECONDS = 7 * 24 * 60 * 60;

// Shared hash tag keeps all scripting telemetry keys in one Redis cluster slot for Lua scripts.
let KEY_PREFIX = '{scripting}';
let PENDING_BUCKETS_KEY = `${KEY_PREFIX}:pending`;
let CLAIMED_BUCKETS_KEY = `${KEY_PREFIX}:claimed`;

let Sentry = getSentry();

let recordScript = `
local bucket = ARGV[1]
local snippet = ARGV[2]
local isSuccess = tonumber(ARGV[3])
local isError = tonumber(ARGV[4])
local astHit = tonumber(ARGV[5])
local astMiss = tonumber(ARGV[6])
local wallMs = tonumber(ARGV[7])
local activeMs = tonumber(ARGV[8])
local fuel = tonumber(ARGV[9])
local extCalls = tonumber(ARGV[10])
local peakBytes = tonumber(ARGV[11])
local ttl = tonumber(ARGV[12])
local errHash = ARGV[13]
local errSample = ARGV[14]
local maxErrHashes = tonumber(ARGV[15])
local overflowHash = ARGV[16]
local overflowSample = ARGV[17]

redis.call('HINCRBY', KEYS[1], snippet .. '|exec', 1)
if isSuccess > 0 then
  redis.call('HINCRBY', KEYS[1], snippet .. '|ok', isSuccess)
end
if isError > 0 then
  redis.call('HINCRBY', KEYS[1], snippet .. '|err', isError)
end
if astHit > 0 then
  redis.call('HINCRBY', KEYS[1], snippet .. '|hit', astHit)
end
if astMiss > 0 then
  redis.call('HINCRBY', KEYS[1], snippet .. '|miss', astMiss)
end
if wallMs > 0 then
  redis.call('HINCRBY', KEYS[1], snippet .. '|wall_sum', wallMs)
  local currentMaxWall = tonumber(redis.call('HGET', KEYS[1], snippet .. '|wall_max') or '0')
  if wallMs > currentMaxWall then
    redis.call('HSET', KEYS[1], snippet .. '|wall_max', wallMs)
  end
end
if activeMs > 0 then
  redis.call('HINCRBY', KEYS[1], snippet .. '|active_sum', activeMs)
end
if fuel > 0 then
  redis.call('HINCRBY', KEYS[1], snippet .. '|fuel_sum', fuel)
end
if extCalls > 0 then
  redis.call('HINCRBY', KEYS[1], snippet .. '|ext_sum', extCalls)
end
if peakBytes > 0 then
  local currentMaxPeak = tonumber(redis.call('HGET', KEYS[1], snippet .. '|peak_max') or '0')
  if peakBytes > currentMaxPeak then
    redis.call('HSET', KEYS[1], snippet .. '|peak_max', peakBytes)
  end
end
redis.call('EXPIRE', KEYS[1], ttl)

if errHash ~= '' then
  local errField = snippet .. '|' .. errHash
  if redis.call('HEXISTS', KEYS[2], errField) == 1 then
    redis.call('HINCRBY', KEYS[2], errField, 1)
  else
    local card = tonumber(redis.call('HGET', KEYS[4], snippet) or '0')
    if card < maxErrHashes then
      redis.call('HINCRBY', KEYS[4], snippet, 1)
      redis.call('HINCRBY', KEYS[2], errField, 1)
      redis.call('HSETNX', KEYS[3], errField, errSample)
      redis.call('EXPIRE', KEYS[4], ttl)
    else
      local overflowField = snippet .. '|' .. overflowHash
      redis.call('HINCRBY', KEYS[2], overflowField, 1)
      redis.call('HSETNX', KEYS[3], overflowField, overflowSample)
    end
  end
  redis.call('EXPIRE', KEYS[2], ttl)
  redis.call('EXPIRE', KEYS[3], ttl)
end

redis.call('ZADD', KEYS[5], tonumber(bucket), bucket)

return 1
`;

let claimScript = `
redis.call('ZREM', KEYS[8], ARGV[1])

local hasUsage = redis.call('EXISTS', KEYS[1])
local hasErrors = redis.call('EXISTS', KEYS[2])

if hasUsage == 0 and hasErrors == 0 then
  redis.call('DEL', KEYS[3], KEYS[4])
  return 0
end

if hasUsage == 1 then
  redis.call('RENAME', KEYS[1], KEYS[5])
  redis.call('EXPIRE', KEYS[5], tonumber(ARGV[3]))
end

if hasErrors == 1 then
  redis.call('RENAME', KEYS[2], KEYS[6])
  redis.call('EXPIRE', KEYS[6], tonumber(ARGV[3]))
end

if redis.call('EXISTS', KEYS[3]) == 1 then
  redis.call('RENAME', KEYS[3], KEYS[7])
  redis.call('EXPIRE', KEYS[7], tonumber(ARGV[3]))
end

redis.call('DEL', KEYS[4])
redis.call('SADD', KEYS[9], ARGV[2])

return 1
`;

let redis: (() => Promise<any>) | undefined;

let getRedis = async () => {
  if (!redis) {
    let { createRedisClient } = await import('@metorial/redis');
    redis = createRedisClient({}).lazy();
  }

  return await redis();
};

let getUsageBucketKey = (bucketStartMs: number) => `${KEY_PREFIX}:usage:${bucketStartMs}`;
let getErrorsBucketKey = (bucketStartMs: number) => `${KEY_PREFIX}:errors:${bucketStartMs}`;
let getSamplesBucketKey = (bucketStartMs: number) => `${KEY_PREFIX}:samples:${bucketStartMs}`;
let getErrorCardKey = (bucketStartMs: number) => `${KEY_PREFIX}:err_card:${bucketStartMs}`;

export let getClaimedBucketKeys = (token: string) => ({
  usageKey: `${KEY_PREFIX}:claimed:${token}:usage`,
  errorsKey: `${KEY_PREFIX}:claimed:${token}:errors`,
  samplesKey: `${KEY_PREFIX}:claimed:${token}:samples`
});

export let parseClaimedBucketToken = (token: string) => {
  let [bucketStartMs, nonce] = token.split(':');
  return { bucketStartMs: Number(bucketStartMs), nonce: nonce! };
};

let toNonNegativeInt = (value: number | undefined) => {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value);
};

export let bufferScriptExecution = async (d: {
  snippetOid: bigint;
  outcome: 'success' | 'error';
  astCacheStatus: 'hit' | 'miss' | 'bypassed';
  metrics: ExecutionMetrics;
  error?: ScriptExecutionError;
  ts?: Date;
}) => {
  let now = d.ts ?? new Date();
  let bucketStartMs = floorToUsageBucket(now);

  let errorHash = d.error ? computeErrorHash(d.error) : '';
  let errorSampleJson = d.error ? JSON.stringify(buildErrorSample(d.error, now)) : '';
  let overflowSampleJson = d.error ? JSON.stringify(buildOverflowErrorSample(now)) : '';

  try {
    let client = await getRedis();

    await client.eval(recordScript, {
      keys: [
        getUsageBucketKey(bucketStartMs),
        getErrorsBucketKey(bucketStartMs),
        getSamplesBucketKey(bucketStartMs),
        getErrorCardKey(bucketStartMs),
        PENDING_BUCKETS_KEY
      ],
      arguments: [
        String(bucketStartMs),
        d.snippetOid.toString(),
        d.outcome === 'success' ? '1' : '0',
        d.outcome === 'error' ? '1' : '0',
        d.astCacheStatus === 'hit' ? '1' : '0',
        d.astCacheStatus === 'miss' ? '1' : '0',
        String(toNonNegativeInt(d.metrics.wallMs)),
        String(toNonNegativeInt(d.metrics.activeMs)),
        String(toNonNegativeInt(d.metrics.fuelConsumed)),
        String(toNonNegativeInt(d.metrics.externalCalls)),
        String(toNonNegativeInt(d.metrics.peakBytes)),
        String(BUCKET_TTL_SECONDS),
        errorHash,
        errorSampleJson,
        String(SCRIPT_MAX_ERROR_HASHES_PER_SNIPPET_PER_BUCKET),
        SCRIPT_ERROR_OVERFLOW_HASH,
        overflowSampleJson
      ]
    });
  } catch (error) {
    Sentry.captureException(error);
    console.error('Could not buffer script execution telemetry:', error);
  }
};

export let listPendingTelemetryBuckets = async (d: { before: number; limit: number }) => {
  let client = await getRedis();
  let buckets: string[] = await client.zRangeByScore(PENDING_BUCKETS_KEY, 0, d.before, {
    LIMIT: { offset: 0, count: d.limit }
  });

  return buckets.map(Number);
};

export let claimTelemetryBucket = async (bucketStartMs: number) => {
  let client = await getRedis();
  let token = `${bucketStartMs}:${randomBytes(8).toString('hex')}`;
  let claimedKeys = getClaimedBucketKeys(token);

  let claimed = await client.eval(claimScript, {
    keys: [
      getUsageBucketKey(bucketStartMs),
      getErrorsBucketKey(bucketStartMs),
      getSamplesBucketKey(bucketStartMs),
      getErrorCardKey(bucketStartMs),
      claimedKeys.usageKey,
      claimedKeys.errorsKey,
      claimedKeys.samplesKey,
      PENDING_BUCKETS_KEY,
      CLAIMED_BUCKETS_KEY
    ],
    arguments: [String(bucketStartMs), token, String(CLAIMED_TTL_SECONDS)]
  });

  return Number(claimed) === 1 ? token : null;
};

export let listClaimedTelemetryBuckets = async (limit: number) => {
  let client = await getRedis();
  let tokens: string[] = await client.sRandMemberCount(CLAIMED_BUCKETS_KEY, limit);
  return tokens ?? [];
};

export let readClaimedTelemetryBucket = async (token: string) => {
  let client = await getRedis();
  let { usageKey, errorsKey, samplesKey } = getClaimedBucketKeys(token);

  let [usage, errors, samples] = await Promise.all([
    client.hGetAll(usageKey) as Promise<Record<string, string>>,
    client.hGetAll(errorsKey) as Promise<Record<string, string>>,
    client.hGetAll(samplesKey) as Promise<Record<string, string>>
  ]);

  return { usage, errors, samples };
};

export let deleteClaimedTelemetryFields = async (d: {
  token: string;
  usageFields: string[];
  errorFields: string[];
}) => {
  let client = await getRedis();
  let { usageKey, errorsKey, samplesKey } = getClaimedBucketKeys(d.token);

  let ops: Promise<unknown>[] = [];
  if (d.usageFields.length) ops.push(client.hDel(usageKey, d.usageFields));
  if (d.errorFields.length) {
    ops.push(client.hDel(errorsKey, d.errorFields));
    ops.push(client.hDel(samplesKey, d.errorFields));
  }

  if (ops.length) await Promise.all(ops);
};

export let acknowledgeClaimedTelemetryBucket = async (token: string) => {
  let client = await getRedis();
  let { usageKey, errorsKey, samplesKey } = getClaimedBucketKeys(token);

  await client.del([usageKey, errorsKey, samplesKey]);
  await client.sRem(CLAIMED_BUCKETS_KEY, token);
};
