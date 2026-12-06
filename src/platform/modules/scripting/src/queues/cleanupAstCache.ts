import { createCron } from '@metorial/cron';
import { db } from '@metorial/db';
import {
  combineQueueProcessors,
  createQueue,
  deleteInChunks,
  hourlyPacedDelay
} from '@metorial/queue';
import { SCRIPT_AST_CACHE_IDLE_TTL_MS, SCRIPT_CLEANUP_CHUNK_SIZE } from '../constants';

export let scriptingAstCacheCleanupQueue = createQueue<{ cutoff: string }>({
  name: 'scripting/astCache/cleanup',
  workerOpts: { concurrency: 1, limiter: { max: 1, duration: 1000 } }
});

export let scriptingAstCacheCleanupProcessor = scriptingAstCacheCleanupQueue.process(
  async data => {
    let cutoff = new Date(data.cutoff);

    let { hasMore } = await deleteInChunks({
      chunkSize: SCRIPT_CLEANUP_CHUNK_SIZE,
      selectKeys: take =>
        db.scriptAstCache.findMany({
          where: { lastUsedAt: { lt: cutoff } },
          take,
          select: { oid: true }
        }),
      deleteKeys: keys =>
        db.scriptAstCache.deleteMany({
          where: { oid: { in: keys.map(row => row.oid) } }
        })
    });

    if (hasMore) await scriptingAstCacheCleanupQueue.add(data, hourlyPacedDelay());
  }
);

export let scriptingAstCacheCleanupCron = createCron(
  { name: 'scripting/astCache/cleanup/cron', cron: '0 * * * *' },
  async () => {
    await scriptingAstCacheCleanupQueue.add({
      cutoff: new Date(Date.now() - SCRIPT_AST_CACHE_IDLE_TTL_MS).toISOString()
    });
  }
);

export let scriptingAstCacheCleanupProcessors = combineQueueProcessors([
  scriptingAstCacheCleanupCron,
  scriptingAstCacheCleanupProcessor
]);
