import { createCron } from '@metorial/cron';
import { db } from '@metorial/db';
import {
  combineQueueProcessors,
  createQueue,
  dailyPacedDelay,
  deleteInChunks
} from '@metorial/queue';
import {
  SCRIPT_CLEANUP_CHUNK_SIZE,
  SCRIPT_ERROR_RETENTION_MS,
  SCRIPT_USAGE_RETENTION_MS
} from '../constants';

export let scriptingUsageRetentionQueue = createQueue<{ cutoff: string }>({
  name: 'scripting/usage/retention',
  workerOpts: { concurrency: 1, limiter: { max: 1, duration: 1000 } }
});

export let scriptingUsageRetentionProcessor = scriptingUsageRetentionQueue.process(
  async data => {
    let cutoff = new Date(data.cutoff);

    let { hasMore } = await deleteInChunks({
      chunkSize: SCRIPT_CLEANUP_CHUNK_SIZE,
      selectKeys: take =>
        db.scriptUsageBucket.findMany({
          where: { bucketStartAt: { lt: cutoff } },
          take,
          select: { oid: true }
        }),
      deleteKeys: keys =>
        db.scriptUsageBucket.deleteMany({
          where: { oid: { in: keys.map(row => row.oid) } }
        })
    });

    if (hasMore) await scriptingUsageRetentionQueue.add(data, dailyPacedDelay());
  }
);

export let scriptingUsageRetentionCron = createCron(
  { name: 'scripting/usage/retention/cron', cron: '0 * * * *' },
  async () => {
    await scriptingUsageRetentionQueue.add({
      cutoff: new Date(Date.now() - SCRIPT_USAGE_RETENTION_MS).toISOString()
    });
  }
);

export let scriptingErrorRetentionQueue = createQueue<{ cutoff: string }>({
  name: 'scripting/errors/retention',
  workerOpts: { concurrency: 1, limiter: { max: 1, duration: 1000 } }
});

export let scriptingErrorRetentionProcessor = scriptingErrorRetentionQueue.process(
  async data => {
    let cutoff = new Date(data.cutoff);

    let occurrencesResult = await deleteInChunks({
      chunkSize: SCRIPT_CLEANUP_CHUNK_SIZE,
      selectKeys: take =>
        db.scriptErrorBucketOccurrence.findMany({
          where: { bucketStartAt: { lt: cutoff } },
          take,
          select: { oid: true }
        }),
      deleteKeys: keys =>
        db.scriptErrorBucketOccurrence.deleteMany({
          where: { oid: { in: keys.map(row => row.oid) } }
        })
    });

    let samplesResult = await deleteInChunks({
      chunkSize: SCRIPT_CLEANUP_CHUNK_SIZE,
      selectKeys: take =>
        db.scriptErrorSample.findMany({
          where: { lastSeenAt: { lt: cutoff } },
          take,
          select: { oid: true }
        }),
      deleteKeys: keys =>
        db.scriptErrorSample.deleteMany({
          where: { oid: { in: keys.map(row => row.oid) } }
        })
    });

    if (occurrencesResult.hasMore || samplesResult.hasMore) {
      await scriptingErrorRetentionQueue.add(data, dailyPacedDelay());
    }
  }
);

export let scriptingErrorRetentionCron = createCron(
  { name: 'scripting/errors/retention/cron', cron: '0 * * * *' },
  async () => {
    await scriptingErrorRetentionQueue.add({
      cutoff: new Date(Date.now() - SCRIPT_ERROR_RETENTION_MS).toISOString()
    });
  }
);

export let scriptingRetentionProcessors = combineQueueProcessors([
  scriptingUsageRetentionCron,
  scriptingUsageRetentionProcessor,
  scriptingErrorRetentionCron,
  scriptingErrorRetentionProcessor
]);
