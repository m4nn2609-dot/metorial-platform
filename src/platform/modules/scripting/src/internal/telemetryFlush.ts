import { db, ID, Prisma, withTransaction } from '@metorial/db';
import { SCRIPT_FLUSH_DB_CHUNK_SIZE } from '../constants';
import {
  emptyUsageCounters,
  getUsageBucketBounds,
  getUsageHashFieldsForSnippet,
  parseErrorsAndSamplesHash,
  parseUsageHash
} from '../lib/bucket';
import type { BufferedErrorEntry, BufferedUsageCounters } from '../lib/types';
import {
  acknowledgeClaimedTelemetryBucket,
  deleteClaimedTelemetryFields,
  parseClaimedBucketToken,
  readClaimedTelemetryBucket
} from './telemetryBuffer';

type UpsertedUsageBucketRow = {
  oid: bigint;
  snippetOid: bigint;
};

type UpsertedErrorSampleRow = {
  oid: bigint;
  snippetOid: bigint;
  hash: string;
};

let parseSampleTimestamp = (iso: string | undefined, fallback: Date) => {
  if (!iso) return fallback;
  let parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? fallback : parsed;
};

export let flushTelemetryBucket = async (token: string) => {
  let { bucketStartMs } = parseClaimedBucketToken(token);
  let { bucketStartAt, bucketEndAt } = getUsageBucketBounds(bucketStartMs);

  let { usage, errors, samples } = await readClaimedTelemetryBucket(token);
  let usageBySnippet = parseUsageHash(usage);
  let errorsBySnippet = parseErrorsAndSamplesHash(errors, samples, bucketStartAt);

  let snippetOidStrings = Array.from(
    new Set([...usageBySnippet.keys(), ...errorsBySnippet.keys()])
  );

  for (
    let offset = 0;
    offset < snippetOidStrings.length;
    offset += SCRIPT_FLUSH_DB_CHUNK_SIZE
  ) {
    let chunkStrings = snippetOidStrings.slice(offset, offset + SCRIPT_FLUSH_DB_CHUNK_SIZE);
    let chunkOids = chunkStrings.map(oid => BigInt(oid));

    let existingSnippets = await db.scriptSnippet.findMany({
      where: { oid: { in: chunkOids } },
      select: { oid: true }
    });
    let existingOidSet = new Set(existingSnippets.map(snippet => snippet.oid.toString()));

    let activeSnippets = chunkStrings.filter(oid => existingOidSet.has(oid));

    if (activeSnippets.length) {
      let usageRows: {
        id: string;
        snippetOid: bigint;
        counters: BufferedUsageCounters;
      }[] = await Promise.all(
        activeSnippets.map(async snippetOidStr => ({
          id: await ID.generateId('scriptUsageBucket'),
          snippetOid: BigInt(snippetOidStr),
          counters: usageBySnippet.get(snippetOidStr) ?? emptyUsageCounters()
        }))
      );

      let errorEntries: BufferedErrorEntry[] = activeSnippets.flatMap(
        snippetOidStr => errorsBySnippet.get(snippetOidStr) ?? []
      );

      let errorRows = await Promise.all(
        errorEntries.map(async entry => ({
          sampleId: await ID.generateId('scriptErrorSample'),
          occurrenceId: await ID.generateId('scriptErrorBucketOccurrence'),
          entry,
          seenAt: parseSampleTimestamp(entry.sample.sampleOccurredAt, bucketEndAt)
        }))
      );

      await withTransaction(async tx => {
        let usageValues = Prisma.join(
          usageRows.map(
            row => Prisma.sql`(
              ${row.id},
              ${row.snippetOid}::bigint,
              ${bucketStartAt},
              ${bucketEndAt},
              ${BigInt(row.counters.executionCount)}::bigint,
              ${BigInt(row.counters.successCount)}::bigint,
              ${BigInt(row.counters.errorCount)}::bigint,
              ${BigInt(row.counters.astCacheHitCount)}::bigint,
              ${BigInt(row.counters.astCacheMissCount)}::bigint,
              ${BigInt(row.counters.wallMsSum)}::bigint,
              ${BigInt(row.counters.wallMsMax)}::bigint,
              ${BigInt(row.counters.activeMsSum)}::bigint,
              ${BigInt(row.counters.fuelConsumedSum)}::bigint,
              ${BigInt(row.counters.externalCallsSum)}::bigint,
              ${BigInt(row.counters.peakBytesMax)}::bigint,
              NOW(),
              NOW()
            )`
          )
        );

        let upsertedBuckets = await tx.$queryRaw<UpsertedUsageBucketRow[]>(Prisma.sql`
          INSERT INTO "ScriptUsageBucket" (
            "id",
            "snippetOid",
            "bucketStartAt",
            "bucketEndAt",
            "executionCount",
            "successCount",
            "errorCount",
            "astCacheHitCount",
            "astCacheMissCount",
            "wallMsSum",
            "wallMsMax",
            "activeMsSum",
            "fuelConsumedSum",
            "externalCallsSum",
            "peakBytesMax",
            "createdAt",
            "updatedAt"
          )
          VALUES ${usageValues}
          ON CONFLICT ("snippetOid", "bucketStartAt") DO UPDATE SET
            "executionCount" = "ScriptUsageBucket"."executionCount" + EXCLUDED."executionCount",
            "successCount" = "ScriptUsageBucket"."successCount" + EXCLUDED."successCount",
            "errorCount" = "ScriptUsageBucket"."errorCount" + EXCLUDED."errorCount",
            "astCacheHitCount" = "ScriptUsageBucket"."astCacheHitCount" + EXCLUDED."astCacheHitCount",
            "astCacheMissCount" = "ScriptUsageBucket"."astCacheMissCount" + EXCLUDED."astCacheMissCount",
            "wallMsSum" = "ScriptUsageBucket"."wallMsSum" + EXCLUDED."wallMsSum",
            "wallMsMax" = GREATEST("ScriptUsageBucket"."wallMsMax", EXCLUDED."wallMsMax"),
            "activeMsSum" = "ScriptUsageBucket"."activeMsSum" + EXCLUDED."activeMsSum",
            "fuelConsumedSum" = "ScriptUsageBucket"."fuelConsumedSum" + EXCLUDED."fuelConsumedSum",
            "externalCallsSum" = "ScriptUsageBucket"."externalCallsSum" + EXCLUDED."externalCallsSum",
            "peakBytesMax" = GREATEST("ScriptUsageBucket"."peakBytesMax", EXCLUDED."peakBytesMax"),
            "updatedAt" = NOW()
          RETURNING "oid", "snippetOid"
        `);

        let bucketOidBySnippet = new Map(
          upsertedBuckets.map(row => [BigInt(row.snippetOid).toString(), BigInt(row.oid)])
        );

        if (errorRows.length) {
          let sampleValues = Prisma.join(
            errorRows.map(
              row => Prisma.sql`(
                ${row.sampleId},
                ${row.entry.snippetOid}::bigint,
                ${row.entry.hash},
                ${row.entry.sample.code},
                ${row.entry.sample.phase ?? null},
                ${row.entry.sample.message},
                ${JSON.stringify(row.entry.sample)}::jsonb,
                ${row.seenAt},
                ${row.seenAt},
                NOW(),
                NOW()
              )`
            )
          );

          let upsertedSamples = await tx.$queryRaw<UpsertedErrorSampleRow[]>(Prisma.sql`
            INSERT INTO "ScriptErrorSample" (
              "id",
              "snippetOid",
              "hash",
              "code",
              "phase",
              "message",
              "sample",
              "firstSeenAt",
              "lastSeenAt",
              "createdAt",
              "updatedAt"
            )
            VALUES ${sampleValues}
            ON CONFLICT ("snippetOid", "hash") DO UPDATE SET
              "lastSeenAt" = GREATEST("ScriptErrorSample"."lastSeenAt", EXCLUDED."lastSeenAt"),
              "updatedAt" = NOW()
            RETURNING "oid", "snippetOid", "hash"
          `);

          let sampleOidByKey = new Map(
            upsertedSamples.map(row => [
              `${BigInt(row.snippetOid).toString()}|${row.hash}`,
              BigInt(row.oid)
            ])
          );

          let occurrenceValues = Prisma.join(
            errorRows.map(row => {
              let snippetKey = row.entry.snippetOid.toString();
              let usageBucketOid = bucketOidBySnippet.get(snippetKey)!;
              let errorSampleOid = sampleOidByKey.get(`${snippetKey}|${row.entry.hash}`)!;

              return Prisma.sql`(
                ${row.occurrenceId},
                ${usageBucketOid}::bigint,
                ${errorSampleOid}::bigint,
                ${row.entry.snippetOid}::bigint,
                ${bucketStartAt},
                ${bucketEndAt},
                ${BigInt(row.entry.count)}::bigint,
                NOW(),
                NOW()
              )`;
            })
          );

          await tx.$executeRaw(Prisma.sql`
            INSERT INTO "ScriptErrorBucketOccurrence" (
              "id",
              "usageBucketOid",
              "errorSampleOid",
              "snippetOid",
              "bucketStartAt",
              "bucketEndAt",
              "count",
              "createdAt",
              "updatedAt"
            )
            VALUES ${occurrenceValues}
            ON CONFLICT ("usageBucketOid", "errorSampleOid") DO UPDATE SET
              "count" = "ScriptErrorBucketOccurrence"."count" + EXCLUDED."count",
              "updatedAt" = NOW()
          `);
        }

        // Refresh AST cache lastUsedAt off the hot path so 6-hour idle cleanup tracks recent usage.
        await tx.scriptAstCache.updateMany({
          where: {
            snippetOid: { in: activeSnippets.map(oid => BigInt(oid)) },
            lastUsedAt: { lt: bucketEndAt }
          },
          data: { lastUsedAt: bucketEndAt }
        });
      });
    }

    let flushedUsageFields = chunkStrings.flatMap(getUsageHashFieldsForSnippet);
    let flushedErrorFields = chunkStrings.flatMap(snippetOidStr =>
      (errorsBySnippet.get(snippetOidStr) ?? []).map(entry => `${snippetOidStr}|${entry.hash}`)
    );

    await deleteClaimedTelemetryFields({
      token,
      usageFields: flushedUsageFields,
      errorFields: flushedErrorFields
    });
  }

  await acknowledgeClaimedTelemetryBucket(token);
};
