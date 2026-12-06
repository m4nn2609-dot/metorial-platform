import { describe, expect, it } from 'vitest';
import { SCRIPT_USAGE_BUCKET_MS } from '../src/constants';
import {
  buildErrorSample,
  computeErrorHash,
  computeSourceBytes,
  computeSourceHash,
  floorToUsageBucket,
  getUsageBucketBounds,
  parseErrorsAndSamplesHash,
  parseUsageHash
} from '../src/lib/bucket';

describe('scripting bucket helpers', () => {
  it('floors timestamps to 15-minute UTC chunks', () => {
    let ts = new Date('2026-12-05T00:29:59.999Z');
    let bucketStartMs = floorToUsageBucket(ts);
    let { bucketStartAt, bucketEndAt } = getUsageBucketBounds(bucketStartMs);

    expect(bucketStartAt.toISOString()).toBe('2026-12-05T00:15:00.000Z');
    expect(bucketEndAt.toISOString()).toBe('2026-12-05T00:30:00.000Z');
    expect(bucketEndAt.getTime() - bucketStartAt.getTime()).toBe(SCRIPT_USAGE_BUCKET_MS);
  });

  it('produces deterministic hashes independent of file key order', () => {
    let hashA = computeSourceHash({
      entry: '/main.ms',
      files: {
        '/main.ms': 'import { x } from "./a"; return x;',
        '/a.ms': 'export let x = 1;'
      }
    });
    let hashB = computeSourceHash({
      entry: '/main.ms',
      files: {
        '/a.ms': 'export let x = 1;',
        '/main.ms': 'import { x } from "./a"; return x;'
      }
    });
    let hashDifferentEntry = computeSourceHash({
      entry: '/a.ms',
      files: {
        '/a.ms': 'export let x = 1;',
        '/main.ms': 'import { x } from "./a"; return x;'
      }
    });

    expect(hashA).toBe(hashB);
    expect(hashA).not.toBe(hashDifferentEntry);
    expect(
      computeSourceBytes({
        '/a.ms': 'abc',
        '/b.ms': '🚀'
      })
    ).toBe(7);

    let errA = {
      code: 'type' as const,
      phase: 'runtime' as const,
      message: 'Cannot read property foo',
      span: { start: 10, end: 15 }
    };
    let errB = { ...errA };
    let errC = { ...errA, message: 'Cannot read property bar' };

    expect(computeErrorHash(errA)).toBe(computeErrorHash(errB));
    expect(computeErrorHash(errA)).not.toBe(computeErrorHash(errC));
  });

  it('parses Redis usage hashes per snippet', () => {
    let parsed = parseUsageHash({
      '101|exec': '10',
      '101|ok': '8',
      '101|err': '2',
      '101|hit': '9',
      '101|miss': '1',
      '101|wall_sum': '420',
      '101|wall_max': '88',
      '101|active_sum': '210',
      '101|fuel_sum': '5000',
      '101|ext_sum': '3',
      '101|peak_max': '16384',
      '202|exec': '1',
      '202|ok': '1'
    });

    expect(parsed.get('101')).toEqual({
      executionCount: 10,
      successCount: 8,
      errorCount: 2,
      astCacheHitCount: 9,
      astCacheMissCount: 1,
      wallMsSum: 420,
      wallMsMax: 88,
      activeMsSum: 210,
      fuelConsumedSum: 5000,
      externalCallsSum: 3,
      peakBytesMax: 16384
    });

    expect(parsed.get('202')?.executionCount).toBe(1);
    expect(parsed.get('202')?.errorCount).toBe(0);
  });

  it('parses Redis error counts and samples with fallback for missing/corrupt samples', () => {
    let fallback = new Date('2026-12-05T00:15:00.000Z');
    let sample = buildErrorSample(
      { code: 'guest_throw', phase: 'runtime', message: 'boom' },
      fallback
    );

    let parsed = parseErrorsAndSamplesHash(
      {
        '101|hashA': '36',
        '101|hashB': '4',
        '101|hashZero': '0'
      },
      {
        '101|hashA': JSON.stringify(sample),
        '101|hashB': '{not-json'
      },
      fallback
    );

    let entries = parsed.get('101') ?? [];
    expect(entries).toHaveLength(2);
    expect(entries[0]).toEqual({
      snippetOid: 101n,
      hash: 'hashA',
      count: 36,
      sample
    });
    expect(entries[1]).toEqual({
      snippetOid: 101n,
      hash: 'hashB',
      count: 4,
      sample: {
        code: 'unknown',
        message: 'Corrupted error sample payload',
        sampleOccurredAt: fallback.toISOString()
      }
    });
  });
});
