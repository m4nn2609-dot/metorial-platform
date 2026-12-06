import { db } from '@metorial/db';
import { expectServiceError, firstPage, uniqueId, useOrganization } from '@metorial/e2e';
import { loadOrganizationFixture } from '@metorial/e2e/db';
import { afterAll, describe, expect, it } from 'vitest';
import { closeScriptingEngine, scriptRunnerService, scriptSnippetService } from '../src';
import { claimTelemetryBucket } from '../src/internal/telemetryBuffer';
import { flushTelemetryBucket } from '../src/internal/telemetryFlush';
import { floorToUsageBucket } from '../src/lib/bucket';

describe('module-scripting', () => {
  let org = useOrganization();

  afterAll(async () => {
    await closeScriptingEngine();
  });

  it('verifies on create, runs multi-file and single-file snippets, caches AST, and flushes telemetry', async () => {
    let fixture = await loadOrganizationFixture(org.ids);

    // Invalid script is rejected on create with a structured error.
    let invalidCreate = await scriptSnippetService.createSnippet({
      organization: fixture.organization,
      instance: fixture.instance,
      input: {
        name: uniqueId('bad-snippet'),
        entry: '/main.ms',
        files: {
          '/main.ms': 'import { nope } from "./missing"; return nope;'
        }
      }
    });
    expect(invalidCreate.status).toBe('error');
    if (invalidCreate.status === 'error') {
      expect(invalidCreate.error.code).toBe('module_link');
    }

    let created = await scriptSnippetService.createSnippet({
      organization: fixture.organization,
      instance: fixture.instance,
      input: {
        name: uniqueId('snippet'),
        entry: '/main.ms',
        files: {
          '/main.ms': `
            import { double } from './lib/math';
            if (input.fail) {
              throw new Error("boom");
            }
            return { doubled: double(input.value) };
          `,
          '/lib/math.ms': 'export let double = n => n * 2;'
        }
      }
    });
    expect(created.status).toBe('success');
    if (created.status !== 'success') return;
    let snippet = created.snippet;

    let listed = await firstPage(
      await scriptSnippetService.listSnippets({
        organization: fixture.organization,
        instance: fixture.instance
      })
    );
    expect(listed.map(item => item.id)).toContain(snippet.id);

    // Cache is already primed at creation time.
    let cachedAst = await db.scriptAstCache.findUnique({
      where: { snippetOid: snippet.oid }
    });
    expect(cachedAst).not.toBeNull();
    expect(cachedAst!.format).toBe('bundle');
    expect(cachedAst!.sourceHash).toBe(snippet.sourceHash);

    let identity = {
      executionId: uniqueId('exec'),
      tenantId: fixture.organization.id,
      principalId: fixture.user.id
    };

    // First run hits the primed cache.
    let firstRun = await scriptRunnerService.runSnippet({
      snippetId: snippet.id,
      organization: fixture.organization,
      instance: fixture.instance,
      identity,
      input: { value: 21, fail: false }
    });
    expect(firstRun.status).toBe('success');
    if (firstRun.status === 'success') expect(firstRun.value).toEqual({ doubled: 42 });

    // Evict cache manually to verify cold-path recompile and cache write.
    await db.scriptAstCache.delete({ where: { snippetOid: snippet.oid } });

    let coldRun = await scriptRunnerService.runSnippet({
      snippetId: snippet.id,
      organization: fixture.organization,
      instance: fixture.instance,
      identity,
      input: { value: 10, fail: false }
    });
    expect(coldRun.status).toBe('success');
    if (coldRun.status === 'success') expect(coldRun.value).toEqual({ doubled: 20 });

    let reCached = await db.scriptAstCache.findUnique({
      where: { snippetOid: snippet.oid }
    });
    expect(reCached).not.toBeNull();

    // Runtime errors are returned cleanly rather than thrown.
    for (let i = 0; i < 3; i++) {
      let errRun = await scriptRunnerService.runSnippet({
        snippetId: snippet.id,
        organization: fixture.organization,
        instance: fixture.instance,
        identity,
        input: { value: 0, fail: true }
      });
      expect(errRun.status).toBe('error');
      if (errRun.status === 'error') {
        expect(errRun.error.code).toBe('guest_throw');
        expect(errRun.error.message).toBe('Uncaught guest exception');
      }
    }

    // Flush the current 15-minute bucket directly to verify Postgres persistence.
    let bucketStartMs = floorToUsageBucket(Date.now());
    let token = await claimTelemetryBucket(bucketStartMs);
    expect(token).not.toBeNull();
    await flushTelemetryBucket(token!);

    let usageBuckets = await firstPage(
      await scriptSnippetService.listUsageBuckets({ snippet })
    );
    let bucket = usageBuckets.find(b => b.bucketStartAt.getTime() === bucketStartMs);
    expect(bucket).toBeDefined();
    expect(bucket!.executionCount).toBe(5n);
    expect(bucket!.successCount).toBe(2n);
    expect(bucket!.errorCount).toBe(3n);
    expect(bucket!.astCacheMissCount).toBe(1n);
    expect(bucket!.astCacheHitCount).toBe(4n);

    let errorSamples = await firstPage(
      await scriptSnippetService.listErrorSamples({ snippet })
    );
    expect(errorSamples).toHaveLength(1);
    expect(errorSamples[0]!.code).toBe('guest_throw');

    let occurrences = await firstPage(
      await scriptSnippetService.listErrorOccurrences({ snippet })
    );
    expect(occurrences).toHaveLength(1);
    expect(occurrences[0]!.count).toBe(3n);
    expect(occurrences[0]!.usageBucketOid).toBe(bucket!.oid);
    expect(occurrences[0]!.errorSampleOid).toBe(errorSamples[0]!.oid);

    // Updating to a single-file snippet switches cache format to AST and increments revision.
    let updatedRes = await scriptSnippetService.updateSnippet({
      snippet,
      input: {
        entry: '/main.ms',
        files: { '/main.ms': 'return input.value + 1;' }
      }
    });
    expect(updatedRes.status).toBe('success');
    if (updatedRes.status !== 'success') return;
    expect(updatedRes.snippet.revision).toBe(2);

    let astCacheAfterUpdate = await db.scriptAstCache.findUnique({
      where: { snippetOid: snippet.oid }
    });
    expect(astCacheAfterUpdate?.format).toBe('ast');

    // Archiving removes cached AST and blocks future runs.
    await scriptSnippetService.archiveSnippet({ snippet: updatedRes.snippet });
    expect(
      await db.scriptAstCache.findUnique({ where: { snippetOid: snippet.oid } })
    ).toBeNull();

    await expectServiceError(
      scriptRunnerService.runSnippet({
        snippetId: snippet.id,
        organization: fixture.organization,
        instance: fixture.instance,
        identity
      }),
      'not_found'
    );
  });
});
