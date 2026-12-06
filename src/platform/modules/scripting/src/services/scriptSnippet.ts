import { badRequestError, notFoundError, ServiceError } from '@lowerdeck/error';
import { Paginator } from '@lowerdeck/pagination';
import { Service } from '@lowerdeck/service';
import {
  db,
  ID,
  withReplicaReads,
  withTransaction,
  type Instance,
  type Organization,
  type ScriptSnippet,
  type ScriptSnippetStatus
} from '@metorial/db';
import type { InternalModuleSource } from '@metorial/secure-scripting';
import type { Limits } from '@metorial/secure-scripting/language';
import { SCRIPT_AST_FORMAT_VERSION } from '../constants';
import { compileAndVerifyScript, normalizeVirtualFiles } from '../internal/astCache';
import { computeSourceBytes, computeSourceHash } from '../lib/bucket';
import { getRegisteredCapabilityMap } from '../lib/engine';
import type { ScriptSnippetMutationResult } from '../lib/types';

class ScriptSnippetServiceImpl {
  private assertSnippetActive(snippet: Pick<ScriptSnippet, 'status' | 'id'>) {
    if (snippet.status !== 'active') {
      throw new ServiceError(
        badRequestError({
          message: 'Script snippet is archived',
          hint: 'Archived snippets cannot be modified.'
        })
      );
    }
  }

  async createSnippet(d: {
    organization?: Pick<Organization, 'oid'>;
    instance?: Pick<Instance, 'oid'>;
    input: {
      name?: string;
      description?: string | null;
      runtime?: string;
      runtimeVersion?: string;
      entry: string;
      files: Record<string, string>;
      metadata?: PrismaJson.ScriptSnippetMetadata;
    };
    capabilities?: readonly string[];
    capabilityMap?: ReadonlyMap<string, number | undefined>;
    internalModules?: Readonly<Record<string, InternalModuleSource>>;
    limits?: Partial<Limits>;
  }): Promise<ScriptSnippetMutationResult> {
    let runtime = d.input.runtime ?? 'default';
    let runtimeVersion = d.input.runtimeVersion ?? '1';

    let normalized = normalizeVirtualFiles({
      entry: d.input.entry,
      files: d.input.files
    });
    if (!normalized.ok) return { status: 'error', error: normalized.error };

    let compiled = compileAndVerifyScript({
      entry: d.input.entry,
      files: normalized.files,
      limits: d.limits,
      capabilities: d.capabilityMap ?? getRegisteredCapabilityMap(d.capabilities),
      internalModules: d.internalModules
    });
    if (!compiled.ok) return { status: 'error', error: compiled.error };

    let sourceHash = computeSourceHash({
      runtime,
      runtimeVersion,
      entry: d.input.entry,
      files: normalized.files
    });
    let sourceBytes = computeSourceBytes(normalized.files);
    let now = new Date();
    let astBuffer = Buffer.from(compiled.bytes);

    let snippet = await withTransaction(async db => {
      let created = await db.scriptSnippet.create({
        data: {
          id: await ID.generateId('scriptSnippet'),
          status: 'active',
          name: d.input.name ?? null,
          description: d.input.description ?? null,
          runtime,
          runtimeVersion,
          entry: d.input.entry,
          files: normalized.files,
          sourceHash,
          sourceBytes,
          revision: 1,
          metadata: d.input.metadata ?? undefined,
          organizationOid: d.organization?.oid ?? null,
          instanceOid: d.instance?.oid ?? null
        }
      });

      await db.scriptAstCache.create({
        data: {
          snippetOid: created.oid,
          format: compiled.format,
          sourceHash,
          astVersion: SCRIPT_AST_FORMAT_VERSION,
          ast: astBuffer,
          astBytes: compiled.bytes.byteLength,
          lastUsedAt: now
        }
      });

      return created;
    });

    return { status: 'success', snippet };
  }

  async getSnippetById(d: {
    snippetId: string;
    runtime?: string;
    organization?: Pick<Organization, 'oid'>;
    instance?: Pick<Instance, 'oid'>;
    includeArchived?: boolean;
  }) {
    let snippet = await db.scriptSnippet.findFirst({
      where: {
        id: d.snippetId,
        ...(d.runtime !== undefined ? { runtime: d.runtime } : {}),
        ...(d.organization ? { organizationOid: d.organization.oid } : {}),
        ...(d.instance ? { instanceOid: d.instance.oid } : {}),
        ...(d.includeArchived ? {} : { status: 'active' })
      }
    });
    if (!snippet) throw new ServiceError(notFoundError('script_snippet', d.snippetId));

    return snippet;
  }

  async listSnippets(d: {
    runtime?: string;
    runtimeVersions?: string[];
    organization?: Pick<Organization, 'oid'>;
    instance?: Pick<Instance, 'oid'>;
    statuses?: ScriptSnippetStatus[];
    snippetIds?: string[];
  }) {
    return Paginator.create(({ prisma }) =>
      prisma(
        async opts =>
          await db.scriptSnippet.findMany({
            ...opts,
            where: {
              ...(d.runtime !== undefined ? { runtime: d.runtime } : {}),
              ...(d.runtimeVersions !== undefined
                ? { runtimeVersion: { in: d.runtimeVersions } }
                : {}),
              ...(d.organization ? { organizationOid: d.organization.oid } : {}),
              ...(d.instance ? { instanceOid: d.instance.oid } : {}),
              status: d.statuses ? { in: d.statuses } : 'active',
              ...(d.snippetIds !== undefined ? { id: { in: d.snippetIds } } : {})
            }
          })
      )
    );
  }

  async updateSnippet(d: {
    snippet: ScriptSnippet;
    input: {
      name?: string | null;
      description?: string | null;
      runtimeVersion?: string;
      entry?: string;
      files?: Record<string, string>;
      metadata?: PrismaJson.ScriptSnippetMetadata | null;
    };
    capabilities?: readonly string[];
    capabilityMap?: ReadonlyMap<string, number | undefined>;
    internalModules?: Readonly<Record<string, InternalModuleSource>>;
    limits?: Partial<Limits>;
  }): Promise<ScriptSnippetMutationResult> {
    this.assertSnippetActive(d.snippet);

    let sourceChanged = false;
    let sourceData: {
      runtimeVersion?: string;
      entry?: string;
      files?: PrismaJson.ScriptSnippetFiles;
      sourceHash?: string;
      sourceBytes?: number;
      revision?: { increment: number };
    } = {};
    let compiledCache: {
      format: 'ast' | 'bundle';
      sourceHash: string;
      bytes: Uint8Array;
    } | null = null;

    if (
      d.input.entry !== undefined ||
      d.input.files !== undefined ||
      d.input.runtimeVersion !== undefined
    ) {
      let nextEntry = d.input.entry ?? d.snippet.entry;
      let nextFiles = d.input.files ?? d.snippet.files;
      let nextRuntimeVersion = d.input.runtimeVersion ?? d.snippet.runtimeVersion;

      let normalized = normalizeVirtualFiles({ entry: nextEntry, files: nextFiles });
      if (!normalized.ok) return { status: 'error', error: normalized.error };

      let nextSourceHash = computeSourceHash({
        runtime: d.snippet.runtime,
        runtimeVersion: nextRuntimeVersion,
        entry: nextEntry,
        files: normalized.files
      });
      sourceChanged =
        nextSourceHash !== d.snippet.sourceHash ||
        nextRuntimeVersion !== d.snippet.runtimeVersion;

      if (sourceChanged) {
        let compiled = compileAndVerifyScript({
          entry: nextEntry,
          files: normalized.files,
          limits: d.limits,
          capabilities: d.capabilityMap ?? getRegisteredCapabilityMap(d.capabilities),
          internalModules: d.internalModules
        });
        if (!compiled.ok) return { status: 'error', error: compiled.error };

        sourceData = {
          runtimeVersion: nextRuntimeVersion,
          entry: nextEntry,
          files: normalized.files,
          sourceHash: nextSourceHash,
          sourceBytes: computeSourceBytes(normalized.files),
          revision: { increment: 1 }
        };
        compiledCache = {
          format: compiled.format,
          sourceHash: nextSourceHash,
          bytes: compiled.bytes
        };
      }
    }

    let now = new Date();

    let updated = await withTransaction(async db => {
      let row = await db.scriptSnippet.update({
        where: { oid: d.snippet.oid },
        data: {
          ...(d.input.name !== undefined ? { name: d.input.name } : {}),
          ...(d.input.description !== undefined ? { description: d.input.description } : {}),
          ...(d.input.metadata !== undefined
            ? { metadata: d.input.metadata ?? undefined }
            : {}),
          ...sourceData
        }
      });

      if (sourceChanged && compiledCache) {
        let astBuffer = Buffer.from(compiledCache.bytes);

        await db.scriptAstCache.upsert({
          where: { snippetOid: d.snippet.oid },
          create: {
            snippetOid: d.snippet.oid,
            format: compiledCache.format,
            sourceHash: compiledCache.sourceHash,
            astVersion: SCRIPT_AST_FORMAT_VERSION,
            ast: astBuffer,
            astBytes: compiledCache.bytes.byteLength,
            lastUsedAt: now
          },
          update: {
            format: compiledCache.format,
            sourceHash: compiledCache.sourceHash,
            astVersion: SCRIPT_AST_FORMAT_VERSION,
            ast: astBuffer,
            astBytes: compiledCache.bytes.byteLength,
            lastUsedAt: now
          }
        });
      }

      return row;
    });

    return { status: 'success', snippet: updated };
  }

  async archiveSnippet(d: { snippet: ScriptSnippet }) {
    this.assertSnippetActive(d.snippet);

    return await withTransaction(async db => {
      let archived = await db.scriptSnippet.update({
        where: { oid: d.snippet.oid },
        data: {
          status: 'archived',
          archivedAt: new Date()
        }
      });

      await db.scriptAstCache.deleteMany({
        where: { snippetOid: d.snippet.oid }
      });

      return archived;
    });
  }

  async listUsageBuckets(d: { snippet: Pick<ScriptSnippet, 'oid'>; from?: Date; to?: Date }) {
    return Paginator.create(({ prisma }) =>
      prisma(
        async opts =>
          await withReplicaReads(() =>
            db.scriptUsageBucket.findMany({
              ...opts,
              where: {
                snippetOid: d.snippet.oid,
                ...(d.from || d.to
                  ? {
                      bucketStartAt: {
                        ...(d.from ? { gte: d.from } : {}),
                        ...(d.to ? { lt: d.to } : {})
                      }
                    }
                  : {})
              },
              orderBy: { bucketStartAt: 'desc' }
            })
          )
      )
    );
  }

  async listErrorSamples(d: { snippet: Pick<ScriptSnippet, 'oid'>; from?: Date; to?: Date }) {
    return Paginator.create(({ prisma }) =>
      prisma(
        async opts =>
          await withReplicaReads(() =>
            db.scriptErrorSample.findMany({
              ...opts,
              where: {
                snippetOid: d.snippet.oid,
                ...(d.from || d.to
                  ? {
                      lastSeenAt: {
                        ...(d.from ? { gte: d.from } : {}),
                        ...(d.to ? { lt: d.to } : {})
                      }
                    }
                  : {})
              },
              orderBy: { lastSeenAt: 'desc' }
            })
          )
      )
    );
  }

  async listErrorOccurrences(d: {
    snippet: Pick<ScriptSnippet, 'oid'>;
    errorSampleOid?: bigint;
    from?: Date;
    to?: Date;
  }) {
    return Paginator.create(({ prisma }) =>
      prisma(
        async opts =>
          await withReplicaReads(() =>
            db.scriptErrorBucketOccurrence.findMany({
              ...opts,
              where: {
                snippetOid: d.snippet.oid,
                ...(d.errorSampleOid !== undefined
                  ? { errorSampleOid: d.errorSampleOid }
                  : {}),
                ...(d.from || d.to
                  ? {
                      bucketStartAt: {
                        ...(d.from ? { gte: d.from } : {}),
                        ...(d.to ? { lt: d.to } : {})
                      }
                    }
                  : {})
              },
              include: {
                errorSample: true,
                usageBucket: true
              },
              orderBy: { bucketStartAt: 'desc' }
            })
          )
      )
    );
  }
}

export let scriptSnippetService = Service.create(
  'scriptSnippetService',
  () => new ScriptSnippetServiceImpl()
).build();
