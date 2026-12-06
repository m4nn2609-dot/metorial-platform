import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeSourceHash } from '../src/lib/bucket';

let state = vi.hoisted(() => ({
  snippets: new Map<string, any>(),
  astCache: new Map<bigint, any>(),
  buffered: [] as any[]
}));

vi.mock('@metorial/db', () => ({
  db: {
    scriptSnippet: {
      findFirst: vi.fn(async ({ where }: any) => {
        let snippet = state.snippets.get(where.id);
        if (!snippet || snippet.status !== 'active') return null;

        return {
          ...snippet,
          astCache: state.astCache.get(snippet.oid) ?? null
        };
      })
    },
    scriptAstCache: {
      upsert: vi.fn(async ({ where, create, update }: any) => {
        let existing = state.astCache.get(where.snippetOid);
        let next = existing
          ? { ...existing, ...update }
          : { oid: BigInt(state.astCache.size + 1), ...create };
        state.astCache.set(where.snippetOid, next);
        return next;
      }),
      update: vi.fn(async ({ where, data }: any) => {
        let existing = state.astCache.get(where.snippetOid);
        let next = { ...existing, ...data };
        state.astCache.set(where.snippetOid, next);
        return next;
      })
    }
  },
  withUniqueConstraintRecovery: vi.fn(
    async (primary: () => Promise<unknown>) => await primary()
  )
}));

vi.mock('../src/internal/telemetryBuffer', () => ({
  bufferScriptExecution: vi.fn(async (entry: any) => {
    state.buffered.push(entry);
  })
}));

import { closeScriptingEngine } from '../src/lib/engine';
import { scriptRunnerService } from '../src/services/scriptRunner';

let identity = {
  executionId: 'exec_real_1',
  tenantId: 'ten_real',
  principalId: 'usr_real'
};

describe('scriptRunnerService with real @metorial/secure-scripting engine', () => {
  beforeEach(() => {
    state.snippets.clear();
    state.astCache.clear();
    state.buffered.length = 0;
  });

  afterAll(async () => {
    await closeScriptingEngine();
  });

  it('compiles AST on cold run, reuses cached AST on warm run, and forwards runtime errors', async () => {
    let files = {
      '/main.ms': `
        if (input.shouldFail) {
          throw new Error("boom: " + input.reason);
        }
        if (input.returnNothing) {
          return;
        }
        return { sum: input.a + input.b };
      `
    };

    state.snippets.set('scsn_real', {
      oid: 500n,
      id: 'scsn_real',
      status: 'active',
      entry: '/main.ms',
      files,
      sourceHash: computeSourceHash({ entry: '/main.ms', files })
    });

    // Cold run: compiles AST, writes to cache, executes.
    let cold = await scriptRunnerService.runSnippet({
      snippetId: 'scsn_real',
      identity,
      input: { a: 19, b: 23, shouldFail: false, returnNothing: false }
    });

    expect(cold.status).toBe('success');
    if (cold.status === 'success') expect(cold.value).toEqual({ sum: 42 });
    expect(state.astCache.get(500n)?.format).toBe('ast');
    expect(state.buffered[0]?.astCacheStatus).toBe('miss');

    // Warm run: reuses cached AST bytes with zero DB writes.
    let warm = await scriptRunnerService.runSnippet({
      snippetId: 'scsn_real',
      identity,
      input: { a: 5, b: 7, shouldFail: false, returnNothing: false }
    });

    expect(warm.status).toBe('success');
    if (warm.status === 'success') expect(warm.value).toEqual({ sum: 12 });
    expect(state.buffered[1]?.astCacheStatus).toBe('hit');

    // Undefined return value.
    let undef = await scriptRunnerService.runSnippet({
      snippetId: 'scsn_real',
      identity,
      input: { a: 0, b: 0, shouldFail: false, returnNothing: true }
    });

    expect(undef.status).toBe('success');
    if (undef.status === 'success') expect(undef.value).toBeUndefined();

    // Runtime guest error: returned as { status: 'error', error } instead of thrown.
    let err = await scriptRunnerService.runSnippet({
      snippetId: 'scsn_real',
      identity,
      input: { a: 0, b: 0, shouldFail: true, reason: 'invalid state', returnNothing: false }
    });

    expect(err.status).toBe('error');
    if (err.status === 'error') {
      expect(err.error.code).toBe('guest_throw');
      expect(err.error.message).toBe('Uncaught guest exception');
    }
    expect(state.buffered[3]?.outcome).toBe('error');
    expect(state.buffered[3]?.error?.code).toBe('guest_throw');
  });

  it('executes multi-file virtual modules with JSON data imports and caches bundle', async () => {
    let files = {
      '/main.ms': `
        import { format } from './lib/format';
        import defaults from './defaults.json';
        return { message: format(defaults.prefix, input.name) };
      `,
      '/lib/format.ms': `
        export let format = (prefix, name) => prefix + ', ' + name.trim() + '!';
      `,
      '/defaults.json': '{"prefix":"Hello"}'
    };

    state.snippets.set('scsn_multi', {
      oid: 502n,
      id: 'scsn_multi',
      status: 'active',
      entry: '/main.ms',
      files,
      sourceHash: computeSourceHash({ entry: '/main.ms', files })
    });

    let cold = await scriptRunnerService.runSnippet({
      snippetId: 'scsn_multi',
      identity,
      input: { name: '  Ada  ' }
    });

    expect(cold.status).toBe('success');
    if (cold.status === 'success') expect(cold.value).toEqual({ message: 'Hello, Ada!' });
    expect(state.astCache.get(502n)?.format).toBe('bundle');
    expect(state.buffered[0]?.astCacheStatus).toBe('miss');

    let warm = await scriptRunnerService.runSnippet({
      snippetId: 'scsn_multi',
      identity,
      input: { name: 'Grace' }
    });

    expect(warm.status).toBe('success');
    if (warm.status === 'success') expect(warm.value).toEqual({ message: 'Hello, Grace!' });
    expect(state.buffered[1]?.astCacheStatus).toBe('hit');
  });

  it('forwards fuel exhaustion as a returned error', async () => {
    let files = {
      '/main.ms': `
        let total = 0;
        for (let i = 0; i < 100000; i++) {
          total += i;
        }
        return total;
      `
    };

    state.snippets.set('scsn_fuel', {
      oid: 501n,
      id: 'scsn_fuel',
      status: 'active',
      entry: '/main.ms',
      files,
      sourceHash: computeSourceHash({ entry: '/main.ms', files })
    });

    let result = await scriptRunnerService.runSnippet({
      snippetId: 'scsn_fuel',
      identity,
      limits: { fuel: 50 }
    });

    expect(result.status).toBe('error');
    if (result.status === 'error') expect(result.error.code).toBe('fuel');
  });
});
