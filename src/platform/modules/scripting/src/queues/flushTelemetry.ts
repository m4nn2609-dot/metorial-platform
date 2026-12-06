import { createCron } from '@metorial/cron';
import { combineQueueProcessors, createQueue, hourlyPacedDelay } from '@metorial/queue';
import {
  SCRIPT_FLUSH_CLAIM_BATCH_SIZE,
  SCRIPT_FLUSH_GRACE_MS,
  SCRIPT_STUCK_CLAIM_AFTER_MS,
  SCRIPT_USAGE_BUCKET_MS
} from '../constants';
import {
  claimTelemetryBucket,
  listClaimedTelemetryBuckets,
  listPendingTelemetryBuckets,
  parseClaimedBucketToken
} from '../internal/telemetryBuffer';
import { flushTelemetryBucket } from '../internal/telemetryFlush';

let getFlushJobId = (token: string) => {
  let { bucketStartMs, nonce } = parseClaimedBucketToken(token);
  return `scripting-flush-${bucketStartMs}-${nonce}`;
};

export let scriptingTelemetryFlushClaimQueue = createQueue<{}>({
  name: 'scripting/telemetry/flush/claim',
  workerOpts: { concurrency: 1 }
});

export let scriptingTelemetryFlushBucketQueue = createQueue<{ token: string }>({
  name: 'scripting/telemetry/flush/bucket',
  workerOpts: { concurrency: 5, limiter: { max: 10, duration: 1000 } }
});

// Runs 1 minute after every 15-minute UTC boundary (:01, :16, :31, :46) so each closed
// 15-minute chunk clears its 60-second grace window and flushes promptly without minute spread.
export let scriptingTelemetryFlushCron = createCron(
  {
    name: 'scripting/telemetry/flush/cron',
    cron: '1,16,31,46 * * * *',
    spread: false
  },
  async () => {
    await scriptingTelemetryFlushClaimQueue.add({});
  }
);

export let scriptingTelemetryFlushClaimProcessor = scriptingTelemetryFlushClaimQueue.process(
  async () => {
    let now = Date.now();
    let maxClosedBucketStart = now - SCRIPT_USAGE_BUCKET_MS - SCRIPT_FLUSH_GRACE_MS;

    let buckets = await listPendingTelemetryBuckets({
      before: maxClosedBucketStart,
      limit: SCRIPT_FLUSH_CLAIM_BATCH_SIZE
    });

    let claimedTokens: string[] = [];
    for (let bucketStartMs of buckets) {
      let token = await claimTelemetryBucket(bucketStartMs);
      if (token) claimedTokens.push(token);
    }

    let stuckTokens = (
      await listClaimedTelemetryBuckets(SCRIPT_FLUSH_CLAIM_BATCH_SIZE)
    ).filter(
      token =>
        !claimedTokens.includes(token) &&
        parseClaimedBucketToken(token).bucketStartMs + SCRIPT_USAGE_BUCKET_MS <
          now - SCRIPT_STUCK_CLAIM_AFTER_MS
    );

    let jobs = [
      ...claimedTokens.map(token => ({
        data: { token },
        opts: { id: getFlushJobId(token) }
      })),
      ...stuckTokens.map(token => ({
        data: { token },
        opts: { id: `${getFlushJobId(token)}-retry-${Math.floor(now / 60_000)}` }
      }))
    ];

    if (jobs.length) await scriptingTelemetryFlushBucketQueue.addManyWithOps(jobs);

    if (buckets.length === SCRIPT_FLUSH_CLAIM_BATCH_SIZE) {
      await scriptingTelemetryFlushClaimQueue.add({}, hourlyPacedDelay());
    }
  }
);

export let scriptingTelemetryFlushBucketProcessor = scriptingTelemetryFlushBucketQueue.process(
  async data => {
    await flushTelemetryBucket(data.token);
  }
);

export let scriptingTelemetryFlushProcessors = combineQueueProcessors([
  scriptingTelemetryFlushCron,
  scriptingTelemetryFlushClaimProcessor,
  scriptingTelemetryFlushBucketProcessor
]);
