import { ServiceError } from '@lowerdeck/error';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { computeSourceBytes, computeSourceHash } from '../src/lib/bucket';

let mocks = vi.hoisted(() => {
  let tx = {
    scriptSnippet: {
      create: vi.fn(),
      update: vi.fn()
    },
    scriptAstCache: {
      create: vi.fn(),
      upsert: vi.fn(),
      deleteMany: vi.fn()
    }
  };

  let db = {
    scriptSnippet: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: tx.scriptSnippet.create,
      update: tx.scriptSnippet.update
    },
    scriptAstCache: {
      create: tx.scriptAstCache.create,
      upsert: tx.scriptAstCache.upsert,
      deleteMany: tx.scriptAstCache.deleteMany
    },
    scriptUsageBucket: {
      findMany: vi.fn()
    },
    scriptErrorSample: {
      findMany: vi.fn()
    },
    scriptErrorBucketOccurrence: {
      findMany: vi.fn()
    }
  };

  return {
    tx,
    db,
    generateId: vi.fn(async (prefix: string) => `${prefix}_test_1`),
    withTransaction: vi.fn(
      async (cb: (client: typeof tx) => Promise<unknown>) => await cb(tx)
    ),
    withReplicaReads: vi.fn(async (cb: () => Promise<unknown>) => await cb())
  };
});

vi.mock('@metorial/db', () => ({
  db: mocks.db,
  ID: { generateId: mocks.generateId },
  withTransaction: mocks.withTransaction,
  withReplicaReads: mocks.withReplicaReads
}));

import { scriptSnippetService } from '../src/services/scriptSnippet';

describe('scriptSnippetService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('compiles, verifies, stores single-file snippet and primes AST cache on creation', async () => {
    let files = { '/main.ms': 'return input.x + 1;' };
    mocks.tx.scriptSnippet.create.mockImplementation(async ({ data }) => ({
      oid: 1n,
      ...data
    }));
    mocks.tx.scriptAstCache.create.mockResolvedValue({});

    let res = await scriptSnippetService.createSnippet({
      organization: { oid: 10n },
      instance: { oid: 20n },
      input: {
        name: 'Adder',
        description: 'Adds one',
        entry: '/main.ms',
        files
      }
    });

    expect(res.status).toBe('success');
    if (res.status !== 'success') return;

    expect(res.snippet.id).toBe('scriptSnippet_test_1');
    expect(res.snippet.entry).toBe('/main.ms');
    expect(res.snippet.files).toEqual(files);
    expect(res.snippet.sourceHash).toBe(
      computeSourceHash({ runtime: 'default', runtimeVersion: '1', entry: '/main.ms', files })
    );
    expect(res.snippet.sourceBytes).toBe(computeSourceBytes(files));
    expect(res.snippet.revision).toBe(1);
    expect(mocks.tx.scriptAstCache.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        snippetOid: 1n,
        format: 'ast',
        astVersion: 1
      })
    });
  });

  it('compiles, verifies, and primes bundle cache for multi-file virtual snippets', async () => {
    let files = {
      '/main.ms': 'import { add } from "./lib/math"; return add(input.a, input.b);',
      '/lib/math.ms': 'export let add = (a, b) => a + b;'
    };
    mocks.tx.scriptSnippet.create.mockImplementation(async ({ data }) => ({
      oid: 2n,
      ...data
    }));
    mocks.tx.scriptAstCache.create.mockResolvedValue({});

    let res = await scriptSnippetService.createSnippet({
      input: {
        name: 'MultiFile',
        entry: '/main.ms',
        files
      }
    });

    expect(res.status).toBe('success');
    expect(mocks.tx.scriptAstCache.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        snippetOid: 2n,
        format: 'bundle',
        astVersion: 1
      })
    });
  });

  it('returns error without DB write when entry file is missing from files', async () => {
    let res = await scriptSnippetService.createSnippet({
      input: {
        entry: '/missing.ms',
        files: { '/main.ms': 'return 1;' }
      }
    });

    expect(res.status).toBe('error');
    if (res.status === 'error') expect(res.error.code).toBe('admission');
    expect(mocks.tx.scriptSnippet.create).not.toHaveBeenCalled();
  });

  it('returns syntax error without DB write when script fails parsing on create', async () => {
    let res = await scriptSnippetService.createSnippet({
      input: {
        entry: '/main.ms',
        files: { '/main.ms': 'let = ;' }
      }
    });

    expect(res.status).toBe('error');
    if (res.status === 'error') expect(res.error.code).toBe('syntax');
    expect(mocks.tx.scriptSnippet.create).not.toHaveBeenCalled();
  });

  it('returns module_link error when a multi-file snippet imports a missing target', async () => {
    let res = await scriptSnippetService.createSnippet({
      input: {
        entry: '/main.ms',
        files: {
          '/main.ms': 'import { nope } from "./missing"; return nope;',
          '/other.ms': 'export let ok = 1;'
        }
      }
    });

    expect(res.status).toBe('error');
    if (res.status === 'error') {
      expect(res.error.code).toBe('module_link');
      expect(res.error.reason).toBe('missing_target');
    }
    expect(mocks.tx.scriptSnippet.create).not.toHaveBeenCalled();
  });

  it('returns module_link error on cyclic virtual module dependencies', async () => {
    let res = await scriptSnippetService.createSnippet({
      input: {
        entry: '/main.ms',
        files: {
          '/main.ms': 'import { a } from "./a"; return a;',
          '/a.ms': 'import { b } from "./b"; export let a = b;',
          '/b.ms': 'import { a } from "./a"; export let b = a;'
        }
      }
    });

    expect(res.status).toBe('error');
    if (res.status === 'error') {
      expect(res.error.code).toBe('module_link');
      expect(res.error.reason).toBe('cyclic_dependency');
    }
    expect(mocks.tx.scriptSnippet.create).not.toHaveBeenCalled();
  });

  it('returns json_syntax error for invalid reachable JSON data file', async () => {
    let res = await scriptSnippetService.createSnippet({
      input: {
        entry: '/main.ms',
        files: {
          '/main.ms': 'import cfg from "./cfg.json"; return cfg;',
          '/cfg.json': '{ invalid json }'
        }
      }
    });

    expect(res.status).toBe('error');
    if (res.status === 'error') expect(res.error.code).toBe('json_syntax');
    expect(mocks.tx.scriptSnippet.create).not.toHaveBeenCalled();
  });

  it('returns error on oversized source', async () => {
    let huge = 'a'.repeat(70_000);

    let res = await scriptSnippetService.createSnippet({
      input: { entry: '/main.ms', files: { '/main.ms': huge } }
    });

    expect(res.status).toBe('error');
    expect(mocks.tx.scriptSnippet.create).not.toHaveBeenCalled();
  });

  it('throws notFoundError when snippet does not exist', async () => {
    mocks.db.scriptSnippet.findFirst.mockResolvedValue(null);

    await expect(
      scriptSnippetService.getSnippetById({ snippetId: 'scsn_missing' })
    ).rejects.toMatchObject({
      data: expect.objectContaining({ status: 404 })
    });
  });

  it('verifies, increments revision, and refreshes AST cache when files change on update', async () => {
    let originalFiles = { '/main.ms': 'return 1;' };
    let nextFiles = {
      '/main.ms': 'import { v } from "./val"; return v;',
      '/val.ms': 'export let v = 2;'
    };
    let snippet = {
      oid: 5n,
      id: 'scsn_1',
      status: 'active' as const,
      name: 'v1',
      description: null,
      runtime: 'default',
      runtimeVersion: '1',
      entry: '/main.ms',
      files: originalFiles,
      sourceHash: computeSourceHash({ entry: '/main.ms', files: originalFiles }),
      sourceBytes: computeSourceBytes(originalFiles),
      revision: 1,
      metadata: null,
      organizationOid: null,
      instanceOid: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      archivedAt: null
    };

    mocks.tx.scriptSnippet.update.mockResolvedValue({
      ...snippet,
      files: nextFiles,
      sourceHash: computeSourceHash({ entry: '/main.ms', files: nextFiles }),
      revision: 2
    });
    mocks.tx.scriptAstCache.upsert.mockResolvedValue({});

    let res = await scriptSnippetService.updateSnippet({
      snippet,
      input: { files: nextFiles }
    });

    expect(res.status).toBe('success');
    if (res.status === 'success') expect(res.snippet.revision).toBe(2);
    expect(mocks.tx.scriptAstCache.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { snippetOid: 5n },
        update: expect.objectContaining({ format: 'bundle' })
      })
    );
  });

  it('returns error without modifying DB when updated files fail verification', async () => {
    let originalFiles = { '/main.ms': 'return 1;' };
    let snippet = {
      oid: 5n,
      id: 'scsn_1',
      status: 'active' as const,
      name: 'v1',
      description: null,
      runtime: 'default',
      runtimeVersion: '1',
      entry: '/main.ms',
      files: originalFiles,
      sourceHash: computeSourceHash({ entry: '/main.ms', files: originalFiles }),
      sourceBytes: computeSourceBytes(originalFiles),
      revision: 1,
      metadata: null,
      organizationOid: null,
      instanceOid: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      archivedAt: null
    };

    let res = await scriptSnippetService.updateSnippet({
      snippet,
      input: { files: { '/main.ms': 'let = ;' } }
    });

    expect(res.status).toBe('error');
    expect(mocks.tx.scriptSnippet.update).not.toHaveBeenCalled();
    expect(mocks.tx.scriptAstCache.upsert).not.toHaveBeenCalled();
  });

  it('preserves AST cache when only metadata/name changes', async () => {
    let originalFiles = { '/main.ms': 'return 1;' };
    let snippet = {
      oid: 6n,
      id: 'scsn_2',
      status: 'active' as const,
      name: 'old',
      description: null,
      runtime: 'default',
      runtimeVersion: '1',
      entry: '/main.ms',
      files: originalFiles,
      sourceHash: computeSourceHash({ entry: '/main.ms', files: originalFiles }),
      sourceBytes: computeSourceBytes(originalFiles),
      revision: 1,
      metadata: null,
      organizationOid: null,
      instanceOid: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      archivedAt: null
    };

    mocks.tx.scriptSnippet.update.mockResolvedValue({ ...snippet, name: 'new' });

    let res = await scriptSnippetService.updateSnippet({
      snippet,
      input: { name: 'new' }
    });

    expect(res.status).toBe('success');
    expect(mocks.tx.scriptAstCache.upsert).not.toHaveBeenCalled();
  });

  it('archives a snippet and deletes its cached AST', async () => {
    let files = { '/main.ms': 'return 1;' };
    let snippet = {
      oid: 7n,
      id: 'scsn_3',
      status: 'active' as const,
      name: 'tmp',
      description: null,
      runtime: 'default',
      runtimeVersion: '1',
      entry: '/main.ms',
      files,
      sourceHash: computeSourceHash({ entry: '/main.ms', files }),
      sourceBytes: computeSourceBytes(files),
      revision: 1,
      metadata: null,
      organizationOid: null,
      instanceOid: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      archivedAt: null
    };

    mocks.tx.scriptSnippet.update.mockResolvedValue({
      ...snippet,
      status: 'archived',
      archivedAt: new Date()
    });

    let archived = await scriptSnippetService.archiveSnippet({ snippet });

    expect(archived.status).toBe('archived');
    expect(mocks.tx.scriptAstCache.deleteMany).toHaveBeenCalledWith({
      where: { snippetOid: 7n }
    });
  });

  it('rejects mutations on archived snippets', async () => {
    let files = { '/main.ms': 'return 1;' };
    let snippet = {
      oid: 8n,
      id: 'scsn_4',
      status: 'archived' as const,
      name: 'done',
      description: null,
      runtime: 'default',
      runtimeVersion: '1',
      entry: '/main.ms',
      files,
      sourceHash: computeSourceHash({ entry: '/main.ms', files }),
      sourceBytes: computeSourceBytes(files),
      revision: 1,
      metadata: null,
      organizationOid: null,
      instanceOid: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      archivedAt: new Date()
    };

    await expect(
      scriptSnippetService.updateSnippet({ snippet, input: { name: 'nope' } })
    ).rejects.toBeInstanceOf(ServiceError);
    await expect(scriptSnippetService.archiveSnippet({ snippet })).rejects.toBeInstanceOf(
      ServiceError
    );
  });
});
