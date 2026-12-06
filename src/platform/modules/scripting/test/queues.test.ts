import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SCRIPT_USAGE_BUCKET_MS } from '../src/constants';

let mocks = vi.hoisted(() => {
  let handlers = new Map<string, (data: any) => Promise<void>>();
  let cronHandlers = new Map<string, () => Promise<void>>();
  let queueAdd = new Map<string, ReturnType<typeof vi.fn>>();
  let queueAddManyWithOps = new Map<string, ReturnType<typeof vi.fn>>();

  return {
    handlers,
    cronHandlers,
    queueAdd,
    queueAddManyWithOps,
    db: {
      scriptAstCache: {
        findMany: vi.fn(),
        deleteMany: vi.fn()
      },
      scriptUsageBucket: {
        findMany: vi.fn(),
        deleteMany: vi.fn()
      },
      scriptErrorBucketOccurrence: {
        findMany: vi.fn(),
        deleteMany: vi.fn()
      },
      scriptErrorSample: {
        findMany: vi.fn(),
        deleteMany: vi.fn()
      }
    },
    listPendingTelemetryBuckets: vi.fn(),
    claimTelemetryBucket: vi.fn(),
    listClaimedTelemetryBuckets: vi.fn(),
    flushTelemetryBucket: vi.fn()
  };
});

vi.mock('@metorial/queue', () => ({
  createQueue: vi.fn((opts: { name: string }) => {
    let add = vi.fn();
    let addManyWithOps = vi.fn();
    mocks.queueAdd.set(opts.name, add);
    mocks.queueAddManyWithOps.set(opts.name, addManyWithOps);

    return {
      name: opts.name,
      add,
      addMany: vi.fn(),
      addManyWithOps,
      process: vi.fn((cb: (data: any) => Promise<void>) => {
        mocks.handlers.set(opts.name, cb);
        return { name: opts.name };
      })
    };
  }),
  combineQueueProcessors: vi.fn((processors: unknown[]) => processors),
  hourlyPacedDelay: vi.fn(() => ({ delay: 500 })),
  dailyPacedDelay: vi.fn(() => ({ delay: 1500 })),
  deleteInChunks: vi.fn(
    async (opts: {
      chunkSize: number;
      selectKeys: (take: number) => Promise<unknown[]>;
      deleteKeys: (keys: unknown[]) => Promise<unknown>;
    }) => {
      let keys = await opts.selectKeys(opts.chunkSize);
      if (!keys.length) return { deleted: 0, hasMore: false };
      await opts.deleteKeys(keys);
      return { deleted: keys.length, hasMore: keys.length === opts.chunkSize };
    }
  )
}));

vi.mock('@metorial/cron', () => ({
  createCron: vi.fn((opts: { name: string }, handler: () => Promise<void>) => {
    mocks.cronHandlers.set(opts.name, handler);
    return { name: opts.name };
  })
}));

vi.mock('@metorial/db', () => ({
  db: mocks.db
}));

vi.mock('../src/internal/telemetryBuffer', () => ({
  listPendingTelemetryBuckets: mocks.listPendingTelemetryBuckets,
  claimTelemetryBucket: mocks.claimTelemetryBucket,
  listClaimedTelemetryBuckets: mocks.listClaimedTelemetryBuckets,
  parseClaimedBucketToken: (token: string) => {
    let [bucketStartMs, nonce] = token.split(':');
    return { bucketStartMs: Number(bucketStartMs), nonce: nonce! };
  }
}));

vi.mock('../src/internal/telemetryFlush', () => ({
  flushTelemetryBucket: mocks.flushTelemetryBucket
}));

import '../src/queues';

describe('scripting queues and crons', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('claims closed 15-minute buckets and retries stuck claims', async () => {
    let closedBucket = Date.now() - SCRIPT_USAGE_BUCKET_MS - 120_000;
    let stuckBucket = Date.now() - SCRIPT_USAGE_BUCKET_MS - 20 * 60_000;

    mocks.listPendingTelemetryBuckets.mockResolvedValue([closedBucket]);
    mocks.claimTelemetryBucket.mockResolvedValue(`${closedBucket}:n1`);
    mocks.listClaimedTelemetryBuckets.mockResolvedValue([`${stuckBucket}:stuck`]);

    await mocks.handlers.get('scripting/telemetry/flush/claim')!({});

    expect(mocks.claimTelemetryBucket).toHaveBeenCalledWith(closedBucket);
    let addManyWithOps = mocks.queueAddManyWithOps.get('scripting/telemetry/flush/bucket')!;
    expect(addManyWithOps).toHaveBeenCalledTimes(1);
    let jobs = addManyWithOps.mock.calls[0]![0];
    expect(jobs).toHaveLength(2);
    expect(jobs[0].data).toEqual({ token: `${closedBucket}:n1` });
    expect(jobs[1].data).toEqual({ token: `${stuckBucket}:stuck` });
  });

  it('cleans up AST cache entries unused for 6 hours', async () => {
    let cron = mocks.cronHandlers.get('scripting/astCache/cleanup/cron')!;
    await cron();

    let add = mocks.queueAdd.get('scripting/astCache/cleanup')!;
    expect(add).toHaveBeenCalledTimes(1);
    let cutoff = new Date(add.mock.calls[0]![0].cutoff);
    let ageMs = Date.now() - cutoff.getTime();
    expect(ageMs).toBeGreaterThanOrEqual(6 * 60 * 60 * 1000 - 5_000);
    expect(ageMs).toBeLessThanOrEqual(6 * 60 * 60 * 1000 + 5_000);

    mocks.db.scriptAstCache.findMany.mockResolvedValue([{ oid: 1n }, { oid: 2n }]);
    mocks.db.scriptAstCache.deleteMany.mockResolvedValue({ count: 2 });

    await mocks.handlers.get('scripting/astCache/cleanup')!({ cutoff: cutoff.toISOString() });

    expect(mocks.db.scriptAstCache.deleteMany).toHaveBeenCalledWith({
      where: { oid: { in: [1n, 2n] } }
    });
  });

  it('cleans up usage buckets older than 15 days and errors older than 14 days', async () => {
    await mocks.cronHandlers.get('scripting/usage/retention/cron')!();
    await mocks.cronHandlers.get('scripting/errors/retention/cron')!();

    let usageAdd = mocks.queueAdd.get('scripting/usage/retention')!;
    let errorAdd = mocks.queueAdd.get('scripting/errors/retention')!;

    let usageAgeMs = Date.now() - new Date(usageAdd.mock.calls[0]![0].cutoff).getTime();
    let errorAgeMs = Date.now() - new Date(errorAdd.mock.calls[0]![0].cutoff).getTime();

    expect(usageAgeMs).toBeGreaterThanOrEqual(15 * 24 * 60 * 60 * 1000 - 5_000);
    expect(errorAgeMs).toBeGreaterThanOrEqual(14 * 24 * 60 * 60 * 1000 - 5_000);
    expect(errorAgeMs).toBeLessThanOrEqual(14 * 24 * 60 * 60 * 1000 + 5_000);

    mocks.db.scriptUsageBucket.findMany.mockResolvedValue([{ oid: 10n }]);
    mocks.db.scriptUsageBucket.deleteMany.mockResolvedValue({ count: 1 });
    await mocks.handlers.get('scripting/usage/retention')!({
      cutoff: usageAdd.mock.calls[0]![0].cutoff
    });
    expect(mocks.db.scriptUsageBucket.deleteMany).toHaveBeenCalledWith({
      where: { oid: { in: [10n] } }
    });

    mocks.db.scriptErrorBucketOccurrence.findMany.mockResolvedValue([{ oid: 20n }]);
    mocks.db.scriptErrorBucketOccurrence.deleteMany.mockResolvedValue({ count: 1 });
    mocks.db.scriptErrorSample.findMany.mockResolvedValue([{ oid: 30n }]);
    mocks.db.scriptErrorSample.deleteMany.mockResolvedValue({ count: 1 });

    await mocks.handlers.get('scripting/errors/retention')!({
      cutoff: errorAdd.mock.calls[0]![0].cutoff
    });

    expect(mocks.db.scriptErrorBucketOccurrence.deleteMany).toHaveBeenCalledWith({
      where: { oid: { in: [20n] } }
    });
    expect(mocks.db.scriptErrorSample.deleteMany).toHaveBeenCalledWith({
      where: { oid: { in: [30n] } }
    });
  });
});
