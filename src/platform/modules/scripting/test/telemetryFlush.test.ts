import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildErrorSample } from '../src/lib/bucket';

let mocks = vi.hoisted(() => {
  let tx = {
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
    scriptAstCache: {
      updateMany: vi.fn()
    }
  };

  let db = {
    scriptSnippet: {
      findMany: vi.fn()
    }
  };

  let redisClient = {
    eval: vi.fn(),
    zRangeByScore: vi.fn(),
    sRandMemberCount: vi.fn(),
    hGetAll: vi.fn(),
    hDel: vi.fn(),
    del: vi.fn(),
    sRem: vi.fn()
  };

  return {
    tx,
    db,
    redisClient,
    generateId: vi.fn(async (prefix: string) => `${prefix}_1`),
    withTransaction: vi.fn(async (cb: (client: typeof tx) => Promise<unknown>) => await cb(tx))
  };
});

vi.mock('@metorial/db', () => ({
  db: mocks.db,
  ID: { generateId: mocks.generateId },
  Prisma: {
    sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({ strings, values }),
    join: (items: unknown[]) => ({ items })
  },
  withTransaction: mocks.withTransaction
}));

vi.mock('@metorial/redis', () => ({
  createRedisClient: () => ({
    lazy: () => async () => mocks.redisClient
  })
}));

vi.mock('@lowerdeck/sentry', () => ({
  getSentry: () => ({ captureException: vi.fn() })
}));

import { bufferScriptExecution } from '../src/internal/telemetryBuffer';
import { flushTelemetryBucket } from '../src/internal/telemetryFlush';

describe('scripting telemetry buffer and flush', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('buffers execution metrics and error sample in a single Redis EVAL call', async () => {
    mocks.redisClient.eval.mockResolvedValue(1);

    await bufferScriptExecution({
      snippetOid: 42n,
      outcome: 'error',
      astCacheStatus: 'hit',
      metrics: {
        wallMs: 12.6,
        activeMs: 4.2,
        fuelConsumed: 500,
        externalCalls: 2,
        peakBytes: 4096
      },
      error: {
        code: 'guest_throw',
        phase: 'runtime',
        message: 'runtime error'
      },
      ts: new Date('2026-12-05T00:22:10.000Z')
    });

    expect(mocks.redisClient.eval).toHaveBeenCalledTimes(1);
    let [, options] = mocks.redisClient.eval.mock.calls[0]!;
    let expectedBucket = String(new Date('2026-12-05T00:15:00.000Z').getTime());

    expect(options.keys).toEqual([
      `{scripting}:usage:${expectedBucket}`,
      `{scripting}:errors:${expectedBucket}`,
      `{scripting}:samples:${expectedBucket}`,
      `{scripting}:err_card:${expectedBucket}`,
      '{scripting}:pending'
    ]);
    expect(options.arguments[0]).toBe(expectedBucket);
    expect(options.arguments[1]).toBe('42');
    expect(options.arguments[2]).toBe('0');
    expect(options.arguments[3]).toBe('1');
    expect(options.arguments[4]).toBe('1');
    expect(options.arguments[6]).toBe('13');
    expect(options.arguments[12]).toMatch(/^[a-f0-9]{64}$/);
  });

  it('swallows Redis errors during hot-path telemetry buffering', async () => {
    let errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.redisClient.eval.mockRejectedValue(new Error('redis down'));

    await expect(
      bufferScriptExecution({
        snippetOid: 42n,
        outcome: 'success',
        astCacheStatus: 'hit',
        metrics: { wallMs: 3 }
      })
    ).resolves.toBeUndefined();

    errorSpy.mockRestore();
  });

  it('flushes usage buckets, deduped error samples, bucket occurrences, and refreshes AST lastUsedAt', async () => {
    let bucketStartMs = new Date('2026-12-05T00:15:00.000Z').getTime();
    let token = `${bucketStartMs}:abc123`;
    let sample = buildErrorSample(
      { code: 'guest_throw', phase: 'runtime', message: 'runtime error' },
      new Date('2026-12-05T00:18:00.000Z')
    );

    mocks.redisClient.hGetAll
      .mockResolvedValueOnce({
        '10|exec': '50',
        '10|ok': '14',
        '10|err': '36',
        '10|hit': '49',
        '10|miss': '1',
        '99|exec': '3',
        '99|ok': '3'
      })
      .mockResolvedValueOnce({
        '10|errhash1': '36'
      })
      .mockResolvedValueOnce({
        '10|errhash1': JSON.stringify(sample)
      });

    // Only snippet 10 still exists; snippet 99 was hard-deleted.
    mocks.db.scriptSnippet.findMany.mockResolvedValue([{ oid: 10n }]);

    mocks.tx.$queryRaw
      .mockResolvedValueOnce([{ oid: 500n, snippetOid: 10n }])
      .mockResolvedValueOnce([{ oid: 600n, snippetOid: 10n, hash: 'errhash1' }]);
    mocks.tx.$executeRaw.mockResolvedValue(1);
    mocks.tx.scriptAstCache.updateMany.mockResolvedValue({ count: 1 });

    await flushTelemetryBucket(token);

    expect(mocks.withTransaction).toHaveBeenCalledTimes(1);
    expect(mocks.tx.$queryRaw).toHaveBeenCalledTimes(2);
    expect(mocks.tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(mocks.tx.scriptAstCache.updateMany).toHaveBeenCalledWith({
      where: {
        snippetOid: { in: [10n] },
        lastUsedAt: { lt: new Date('2026-12-05T00:30:00.000Z') }
      },
      data: { lastUsedAt: new Date('2026-12-05T00:30:00.000Z') }
    });
    expect(mocks.redisClient.hDel).toHaveBeenCalled();
    expect(mocks.redisClient.del).toHaveBeenCalledWith([
      `{scripting}:claimed:${token}:usage`,
      `{scripting}:claimed:${token}:errors`,
      `{scripting}:claimed:${token}:samples`
    ]);
    expect(mocks.redisClient.sRem).toHaveBeenCalledWith('{scripting}:claimed', token);
  });
});
