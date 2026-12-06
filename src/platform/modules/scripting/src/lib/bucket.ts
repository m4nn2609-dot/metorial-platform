import { canonicalize } from '@lowerdeck/canonicalize';
import { createHash } from 'node:crypto';
import { SCRIPT_ERROR_OVERFLOW_HASH, SCRIPT_USAGE_BUCKET_MS } from '../constants';
import type {
  BufferedErrorEntry,
  BufferedErrorSample,
  BufferedUsageCounters,
  ScriptExecutionError,
  ScriptSource
} from './types';

let counterFieldMap = {
  exec: 'executionCount',
  ok: 'successCount',
  err: 'errorCount',
  hit: 'astCacheHitCount',
  miss: 'astCacheMissCount',
  wall_sum: 'wallMsSum',
  wall_max: 'wallMsMax',
  active_sum: 'activeMsSum',
  fuel_sum: 'fuelConsumedSum',
  ext_sum: 'externalCallsSum',
  peak_max: 'peakBytesMax'
} as const satisfies Record<string, keyof BufferedUsageCounters>;

type CounterSuffix = keyof typeof counterFieldMap;

export let floorToUsageBucket = (ts: Date | number) => {
  let ms = typeof ts === 'number' ? ts : ts.getTime();
  return ms - (ms % SCRIPT_USAGE_BUCKET_MS);
};

export let getUsageBucketBounds = (bucketStartMs: number) => ({
  bucketStartAt: new Date(bucketStartMs),
  bucketEndAt: new Date(bucketStartMs + SCRIPT_USAGE_BUCKET_MS)
});

export let computeSourceHash = (
  source: ScriptSource & { runtime?: string; runtimeVersion?: string }
) =>
  createHash('sha256')
    .update(
      canonicalize({
        ...(source.runtime !== undefined ? { runtime: source.runtime } : {}),
        ...(source.runtimeVersion !== undefined
          ? { runtimeVersion: source.runtimeVersion }
          : {}),
        entry: source.entry,
        files: source.files
      }),
      'utf8'
    )
    .digest('hex');

export let computeSourceBytes = (files: Record<string, string>) => {
  let total = 0;

  for (let content of Object.values(files)) {
    total += Buffer.byteLength(content, 'utf8');
  }

  return total;
};

export let computeErrorHash = (error: ScriptExecutionError) =>
  createHash('sha256')
    .update(
      canonicalize([
        error.code,
        error.phase ?? null,
        error.reason ?? null,
        error.message,
        error.file ?? null,
        error.span?.start ?? null
      ])
    )
    .digest('hex');

export let buildErrorSample = (
  error: ScriptExecutionError,
  occurredAt: Date
): BufferedErrorSample => ({
  code: error.code,
  ...(error.phase !== undefined ? { phase: error.phase } : {}),
  message: error.message,
  ...(error.reason !== undefined ? { reason: error.reason } : {}),
  ...(error.file !== undefined ? { file: error.file } : {}),
  ...(error.span !== undefined ? { span: error.span } : {}),
  ...(error.trace !== undefined ? { trace: error.trace } : {}),
  ...(error.traceTruncated === true ? { traceTruncated: true as const } : {}),
  ...(error.catchable !== undefined ? { catchable: error.catchable } : {}),
  sampleOccurredAt: occurredAt.toISOString()
});

export let buildOverflowErrorSample = (occurredAt: Date): BufferedErrorSample => ({
  code: SCRIPT_ERROR_OVERFLOW_HASH,
  message: 'Additional distinct errors omitted due to per-bucket sample limit',
  sampleOccurredAt: occurredAt.toISOString()
});

export let emptyUsageCounters = (): BufferedUsageCounters => ({
  executionCount: 0,
  successCount: 0,
  errorCount: 0,
  astCacheHitCount: 0,
  astCacheMissCount: 0,
  wallMsSum: 0,
  wallMsMax: 0,
  activeMsSum: 0,
  fuelConsumedSum: 0,
  externalCallsSum: 0,
  peakBytesMax: 0
});

export let getUsageHashFieldsForSnippet = (snippetOid: string) =>
  Object.keys(counterFieldMap).map(suffix => `${snippetOid}|${suffix}`);

export let parseUsageHash = (hash: Record<string, string>) => {
  let bySnippet = new Map<string, BufferedUsageCounters>();

  for (let [field, rawValue] of Object.entries(hash)) {
    let separator = field.lastIndexOf('|');
    if (separator === -1) continue;

    let snippetOid = field.slice(0, separator);
    let suffix = field.slice(separator + 1) as CounterSuffix;
    let target = counterFieldMap[suffix];
    if (!snippetOid || !target) continue;

    let counters = bySnippet.get(snippetOid) ?? emptyUsageCounters();
    counters[target] = Number(rawValue) || 0;
    bySnippet.set(snippetOid, counters);
  }

  return bySnippet;
};

export let parseErrorsAndSamplesHash = (
  errorsHash: Record<string, string>,
  samplesHash: Record<string, string>,
  fallbackOccurredAt: Date
) => {
  let bySnippet = new Map<string, BufferedErrorEntry[]>();

  for (let [field, rawCount] of Object.entries(errorsHash)) {
    let separator = field.indexOf('|');
    if (separator === -1) continue;

    let snippetOidStr = field.slice(0, separator);
    let hash = field.slice(separator + 1);
    let count = Number(rawCount) || 0;
    if (!snippetOidStr || !hash || count <= 0) continue;

    let sample: BufferedErrorSample;
    let rawSample = samplesHash[field];
    if (rawSample) {
      try {
        sample = JSON.parse(rawSample) as BufferedErrorSample;
      } catch {
        sample = {
          code: 'unknown',
          message: 'Corrupted error sample payload',
          sampleOccurredAt: fallbackOccurredAt.toISOString()
        };
      }
    } else {
      sample = {
        code: hash === SCRIPT_ERROR_OVERFLOW_HASH ? SCRIPT_ERROR_OVERFLOW_HASH : 'unknown',
        message: 'Error sample unavailable',
        sampleOccurredAt: fallbackOccurredAt.toISOString()
      };
    }

    let entries = bySnippet.get(snippetOidStr) ?? [];
    entries.push({
      snippetOid: BigInt(snippetOidStr),
      hash,
      count,
      sample
    });
    bySnippet.set(snippetOidStr, entries);
  }

  return bySnippet;
};
