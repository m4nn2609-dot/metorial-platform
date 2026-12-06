import { ServiceError } from '@lowerdeck/error';
import { v } from '@lowerdeck/validation';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

let store = vi.hoisted(() => {
  let nextOid = 1n;
  let snippets = new Map<string, any>();
  let caches = new Map<bigint, any>();

  let reset = () => {
    nextOid = 1n;
    snippets.clear();
    caches.clear();
  };

  let db = {
    scriptSnippet: {
      create: vi.fn(async ({ data }: any) => {
        let oid = nextOid++;
        let row = {
          oid,
          createdAt: new Date(),
          updatedAt: new Date(),
          archivedAt: null,
          ...data
        };
        snippets.set(row.id, row);
        return row;
      }),
      findFirst: vi.fn(async ({ where, include }: any) => {
        for (let row of snippets.values()) {
          if (where.id !== undefined && row.id !== where.id) continue;
          if (where.status !== undefined && row.status !== where.status) continue;
          if (where.runtime !== undefined && row.runtime !== where.runtime) continue;
          if (
            where.organizationOid !== undefined &&
            row.organizationOid !== where.organizationOid
          )
            continue;
          if (where.instanceOid !== undefined && row.instanceOid !== where.instanceOid)
            continue;

          return include?.astCache
            ? { ...row, astCache: caches.get(row.oid) ?? null }
            : { ...row };
        }
        return null;
      }),
      update: vi.fn(async ({ where, data }: any) => {
        for (let row of snippets.values()) {
          if (row.oid !== where.oid) continue;
          let updated = {
            ...row,
            ...data,
            revision:
              data.revision?.increment !== undefined
                ? row.revision + data.revision.increment
                : (data.revision ?? row.revision),
            updatedAt: new Date()
          };
          snippets.set(updated.id, updated);
          return updated;
        }
        throw new Error('Snippet not found');
      }),
      findMany: vi.fn(async ({ where }: any) => {
        let list: any[] = [];
        for (let row of snippets.values()) {
          if (where.runtime !== undefined && row.runtime !== where.runtime) continue;
          if (
            where.runtimeVersion?.in !== undefined &&
            !where.runtimeVersion.in.includes(row.runtimeVersion)
          )
            continue;
          if (where.status !== undefined) {
            if (typeof where.status === 'string' && row.status !== where.status) continue;
            if (where.status.in && !where.status.in.includes(row.status)) continue;
          }
          list.push(row);
        }
        return list;
      })
    },
    scriptAstCache: {
      create: vi.fn(async ({ data }: any) => {
        let row = { oid: nextOid++, ...data };
        caches.set(data.snippetOid, row);
        return row;
      }),
      upsert: vi.fn(async ({ where, create, update }: any) => {
        let existing = caches.get(where.snippetOid);
        let row = existing ? { ...existing, ...update } : { oid: nextOid++, ...create };
        caches.set(where.snippetOid, row);
        return row;
      }),
      update: vi.fn(async ({ where, data }: any) => {
        let existing = caches.get(where.snippetOid);
        let row = { ...existing, ...data };
        caches.set(where.snippetOid, row);
        return row;
      }),
      deleteMany: vi.fn(async ({ where }: any) => {
        caches.delete(where.snippetOid);
        return { count: 1 };
      })
    }
  };

  return {
    reset,
    snippets,
    caches,
    db,
    bufferScriptExecution: vi.fn(async () => {})
  };
});

vi.mock('@metorial/db', () => ({
  db: store.db,
  ID: {
    generateId: vi.fn(async () => `scsn_${store.snippets.size + 1}`)
  },
  withTransaction: vi.fn(async (cb: (tx: typeof store.db) => Promise<unknown>) =>
    cb(store.db)
  ),
  withReplicaReads: vi.fn(async (cb: () => Promise<unknown>) => cb()),
  withUniqueConstraintRecovery: vi.fn(async (primary: () => Promise<unknown>) => primary())
}));

vi.mock('../src/internal/telemetryBuffer', () => ({
  bufferScriptExecution: store.bufferScriptExecution
}));

import { unregisterScriptRuntime } from '../src/internal/runtimeRegistry';
import {
  defineScriptFunction,
  defineScriptModule,
  defineScriptRuntime
} from '../src/lib/define';
import { closeScriptingEngine, configureScriptingEngine } from '../src/lib/engine';
import { s } from '../src/lib/schema';

let createdRuntimes: string[] = [];

let registerTestRuntime = <T extends { id: string }>(rt: T): T => {
  createdRuntimes.push(rt.id);
  return rt;
};

describe('versioned script runtime API', () => {
  beforeAll(() => {
    configureScriptingEngine({
      isolation: { mode: 'development' },
      workers: 1,
      maxActivePerWorker: 2
    });
  });

  beforeEach(() => {
    store.reset();
    vi.clearAllMocks();
  });

  afterEach(() => {
    for (let id of createdRuntimes) unregisterScriptRuntime(id);
    createdRuntimes = [];
  });

  afterAll(async () => {
    await closeScriptingEngine();
  });

  it('verifies and executes multi-file scripts with globals, stdlib modules, internals, JSON data, and typed context', async () => {
    type DemoContext = {
      logs: Array<{ msg: string; data: unknown }>;
      kv: Map<string, string>;
      env: Record<string, string>;
      fetch: (url: string) => Promise<{ status: number; body: string }>;
    };

    let logFn = defineScriptFunction<DemoContext>({
      description: 'Record a log message',
      args: [s.string(), s.json()],
      result: s.null(),
      handle: ([msg, data], ctx) => {
        ctx.context.logs.push({ msg, data });
        return null;
      }
    });

    let envGetFn = defineScriptFunction<DemoContext>({
      args: [s.string()],
      result: s.json(),
      handle: ([key], ctx) => ctx.context.env[key] ?? null
    });

    let rawFetch = defineScriptFunction<DemoContext>({
      args: [s.string()],
      result: s.object({ status: s.number(), body: s.string() }),
      ordinaryErrors: {
        BLOCKED: 'URL is blocked'
      },
      handle: async ([url], ctx) => {
        if (!url.startsWith('https://')) return ctx.fail('BLOCKED');
        return await ctx.context.fetch(url);
      }
    });

    let httpModule = defineScriptModule<DemoContext>({
      description: 'HTTP client with Response construct',
      internals: { rawFetch },
      source: `
        import { rawFetch } from './__host';

        export class Response {
          status;
          body;
          constructor(status, body) {
            this.status = status;
            this.body = body;
          }
          ok() {
            return this.status >= 200 && this.status < 300;
          }
          json() {
            return JSON.parse(this.body);
          }
        }

        export let get = (url) => {
          let raw = rawFetch(url);
          return new Response(raw.status, raw.body);
        };
      `
    });

    let kvModule = defineScriptModule<DemoContext>({
      description: 'Key-value store',
      functions: {
        get: defineScriptFunction<DemoContext>({
          args: [s.string()],
          result: s.json(),
          handle: ([key], ctx) => ctx.context.kv.get(key) ?? null
        }),
        set: defineScriptFunction<DemoContext>({
          args: [s.string(), s.string()],
          result: s.null(),
          handle: ([key, val], ctx) => {
            ctx.context.kv.set(key, val);
            return null;
          }
        })
      }
    });

    let mathModule = defineScriptModule({
      source: `
        export let sum = (arr) => {
          let total = 0;
          for (let item of arr) {
            total += item;
          }
          return total;
        };
      `
    });

    let configModule = defineScriptModule({
      json: { currency: 'USD', multiplier: 2 }
    });

    let runtime = registerTestRuntime(
      defineScriptRuntime<DemoContext>({
        id: 'test-workflow',
        description: 'Workflow transform runtime',
        defaultVersion: '2',
        versions: {
          '1': {
            status: 'deprecated',
            globals: { log: logFn },
            modules: {
              'std/math': mathModule
            }
          },
          '2': {
            extends: '1',
            status: 'active',
            globals: {
              env: { get: envGetFn }
            },
            modules: {
              'metorial/http': httpModule,
              'metorial/kv': kvModule,
              'metorial/config': configModule
            },
            input: v.object({
              numbers: v.array(v.number()),
              url: v.string()
            }),
            output: v.object({
              total: v.number(),
              currency: v.string(),
              fetched: v.string(),
              stage: v.string(),
              caughtBlocked: v.boolean(),
              cached: v.string()
            })
          }
        }
      })
    );

    // Module-aware verification rejects unknown module or missing export on create().
    let badMod = await runtime.create({
      name: 'BadImport',
      entry: '/main.ms',
      files: { '/main.ms': `import { x } from 'metorial/nope'; return x;` }
    });
    expect(badMod.status).toBe('error');
    if (badMod.status === 'error') {
      expect(badMod.error.code).toBe('module_link');
      expect(badMod.error.reason).toBe('unavailable_internal');
    }

    let badExport = await runtime.create({
      name: 'BadExport',
      entry: '/main.ms',
      files: { '/main.ms': `import { missingFn } from 'metorial/kv'; return missingFn();` }
    });
    expect(badExport.status).toBe('error');
    if (badExport.status === 'error') {
      expect(badExport.error.code).toBe('module_link');
      expect(badExport.error.message).toMatch(/export/i);
    }

    let badGlobalArity = await runtime.create({
      name: 'BadArity',
      entry: '/main.ms',
      files: { '/main.ms': `log('only one arg'); return null;` }
    });
    expect(badGlobalArity.status).toBe('error');

    // Valid multi-file script using all modules, internals, constructs, and globals.
    let created = await runtime.create({
      name: 'FullDemo',
      entry: '/main.ms',
      files: {
        '/main.ms': `
          import { sum } from 'std/math';
          import { get as httpGet } from 'metorial/http';
          import { get as kvGet, set as kvSet } from 'metorial/kv';
          import cfg from 'metorial/config';
          import { scale } from './helpers.ms';

          log('starting', { count: input.numbers.length });
          let total = scale(sum(input.numbers), cfg.multiplier);
          kvSet('last', String(total));

          let res = httpGet(input.url);
          let payload = res.ok() ? res.json().hello : 'failed';

          let caughtBlocked = false;
          try {
            httpGet('http://insecure.example');
          } catch (err) {
            caughtBlocked = err.code === 'BLOCKED';
          }

          return {
            total,
            currency: cfg.currency,
            fetched: payload,
            stage: env.get('STAGE'),
            caughtBlocked,
            cached: kvGet('last')
          };
        `,
        '/helpers.ms': `
          export let scale = (value, factor) => value * factor;
        `
      }
    });

    expect(created.status).toBe('success');
    if (created.status !== 'success') return;
    expect(created.snippet.runtime).toBe('test-workflow');
    expect(created.snippet.runtimeVersion).toBe('2');
    expect(store.caches.get(created.snippet.oid)?.format).toBe('bundle');

    store.db.scriptAstCache.upsert.mockClear();

    let ctx: DemoContext = {
      logs: [],
      kv: new Map(),
      env: { STAGE: 'prod' },
      fetch: async () => ({ status: 200, body: JSON.stringify({ hello: 'world' }) })
    };

    let runResult = await runtime.run({
      snippetId: created.snippet.id,
      identity: { tenantId: 'org_1', principalId: 'usr_1' },
      input: { numbers: [2, 3, 5], url: 'https://api.example.com/data' },
      context: ctx
    });

    expect(runResult.status === 'error' ? runResult.error : null).toBeNull();
    if (runResult.status !== 'success') return;
    expect(runResult.runtimeVersion).toBe('2');
    expect(runResult.value).toEqual({
      total: 20,
      currency: 'USD',
      fetched: 'world',
      stage: 'prod',
      caughtBlocked: true,
      cached: '20'
    });
    expect(ctx.logs).toEqual([{ msg: 'starting', data: { count: 3 } }]);
    // Warm bundle cache hit: zero DB writes on hot path!
    expect(store.db.scriptAstCache.upsert).not.toHaveBeenCalled();

    // Invalid host input throws ServiceError before running guest code.
    await expect(
      runtime.run({
        snippetId: created.snippet.id,
        identity: { tenantId: 'org_1', principalId: 'usr_1' },
        input: { numbers: ['not-a-number'] as any, url: 'https://api.example.com' },
        context: ctx
      })
    ).rejects.toBeInstanceOf(ServiceError);

    // Introspection returns version metadata, globals, and modules.
    let desc = runtime.describe('2');
    expect(desc).toMatchObject({
      version: '2',
      status: 'active',
      globals: expect.arrayContaining([
        expect.objectContaining({ name: 'log', arity: 2 }),
        expect.objectContaining({ name: 'env.get', arity: 1 })
      ]),
      modules: expect.arrayContaining([
        expect.objectContaining({ name: 'metorial/http' }),
        expect.objectContaining({ name: 'metorial/kv', functions: ['get', 'set'] }),
        expect.objectContaining({ name: 'std/math' })
      ])
    });
  });

  it('enforces active/deprecated/sunset/undeclared lifecycle rules and supports version migration', async () => {
    let v1Mod = defineScriptModule({ source: 'export let label = () => "v1";' });
    let v2Mod = defineScriptModule({ source: 'export let label = () => "v2";' });
    let removedMod = defineScriptModule({ source: 'export let old = () => 1;' });

    let runtime = registerTestRuntime(
      defineScriptRuntime({
        id: 'test-lifecycle',
        defaultVersion: '2',
        versions: {
          '0': {
            status: 'sunset'
          },
          '1': {
            status: 'deprecated',
            modules: {
              'app/core': v1Mod,
              'app/legacy': removedMod
            }
          },
          '2': {
            extends: '1',
            status: 'active',
            modules: {
              'app/core': v2Mod,
              'app/legacy': null // removed in v2
            }
          }
        }
      })
    );

    // Cannot create on deprecated or sunset versions.
    await expect(
      runtime.create({
        version: '1',
        entry: '/main.ms',
        files: { '/main.ms': 'return 1;' }
      })
    ).rejects.toBeInstanceOf(ServiceError);

    await expect(
      runtime.create({
        version: '0',
        entry: '/main.ms',
        files: { '/main.ms': 'return 1;' }
      })
    ).rejects.toBeInstanceOf(ServiceError);

    // Removed module ('app/legacy') is unavailable in v2.
    let v2Check = runtime.verify({
      version: '2',
      entry: '/main.ms',
      files: { '/main.ms': `import { old } from 'app/legacy'; return old();` }
    });
    expect(v2Check.status).toBe('error');

    // Seed an existing v1 (deprecated) snippet directly in DB to simulate pre-existing script.
    let v1Row = await store.db.scriptSnippet.create({
      data: {
        id: 'scsn_legacy_v1',
        status: 'active',
        runtime: 'test-lifecycle',
        runtimeVersion: '1',
        entry: '/main.ms',
        files: {
          '/main.ms': `import { label } from 'app/core'; import { old } from 'app/legacy'; return label() + ':' + String(old());`
        },
        sourceHash: 'legacy-hash-v1',
        sourceBytes: 100,
        revision: 1
      }
    });

    // Deprecated v1 snippet still runs under v1's stdlib!
    let v1Run = await runtime.run({
      snippetId: v1Row.id,
      identity: { tenantId: 't1', principalId: 'p1' }
    });
    expect(v1Run.status).toBe('success');
    if (v1Run.status === 'success') {
      expect(v1Run.value).toBe('v1:1');
      expect(v1Run.runtimeVersion).toBe('1');
    }

    // Sunset version (0) AND undeclared version ('999') both fail on run().
    let sunsetRow = await store.db.scriptSnippet.create({
      data: {
        id: 'scsn_sunset',
        status: 'active',
        runtime: 'test-lifecycle',
        runtimeVersion: '0',
        entry: '/main.ms',
        files: { '/main.ms': 'return 1;' },
        sourceHash: 'sunset-hash',
        sourceBytes: 10,
        revision: 1
      }
    });
    let undeclaredRow = await store.db.scriptSnippet.create({
      data: {
        id: 'scsn_undeclared',
        status: 'active',
        runtime: 'test-lifecycle',
        runtimeVersion: '999',
        entry: '/main.ms',
        files: { '/main.ms': 'return 1;' },
        sourceHash: 'undeclared-hash',
        sourceBytes: 10,
        revision: 1
      }
    });

    await expect(
      runtime.run({
        snippetId: sunsetRow.id,
        identity: { tenantId: 't1', principalId: 'p1' }
      })
    ).rejects.toMatchObject({ data: expect.objectContaining({ status: 400 }) });

    await expect(
      runtime.run({
        snippetId: undeclaredRow.id,
        identity: { tenantId: 't1', principalId: 'p1' }
      })
    ).rejects.toMatchObject({ data: expect.objectContaining({ status: 400 }) });

    // Updating an undeclared/sunset snippet without migrating is rejected.
    await expect(
      runtime.update({
        snippet: undeclaredRow,
        entry: '/main.ms',
        files: { '/main.ms': 'return 2;' }
      })
    ).rejects.toBeInstanceOf(ServiceError);

    // Migrating an undeclared/sunset snippet to active v2 succeeds and runs on v2!
    let migrated = await runtime.update({
      snippet: undeclaredRow,
      version: '2',
      entry: '/main.ms',
      files: { '/main.ms': `import { label } from 'app/core'; return label();` }
    });
    expect(migrated.status).toBe('success');
    if (migrated.status !== 'success') return;
    expect(migrated.snippet.runtimeVersion).toBe('2');

    let migratedRun = await runtime.run({
      snippetId: migrated.snippet.id,
      identity: { tenantId: 't1', principalId: 'p1' }
    });
    expect(migratedRun.status).toBe('success');
    if (migratedRun.status === 'success') {
      expect(migratedRun.value).toBe('v2');
      expect(migratedRun.runtimeVersion).toBe('2');
    }
  });

  it('isolates runtimes that share the same module/global names and rejects cross-runtime execution', async () => {
    let runtimeA = registerTestRuntime(
      defineScriptRuntime({
        id: 'test-iso-a',
        defaultVersion: '1',
        versions: {
          '1': {
            globals: {
              who: defineScriptFunction({
                args: [],
                result: s.string(),
                handle: () => 'runtime-A'
              })
            },
            modules: {
              'shared/info': defineScriptModule({
                source: 'export let tag = "A";'
              })
            }
          }
        }
      })
    );

    let runtimeB = registerTestRuntime(
      defineScriptRuntime({
        id: 'test-iso-b',
        defaultVersion: '1',
        versions: {
          '1': {
            globals: {
              who: defineScriptFunction({
                args: [],
                result: s.string(),
                handle: () => 'runtime-B'
              })
            },
            modules: {
              'shared/info': defineScriptModule({
                source: 'export let tag = "B";'
              })
            }
          }
        }
      })
    );

    let code = {
      entry: '/main.ms',
      files: {
        '/main.ms': `import { tag } from 'shared/info'; return who() + ':' + tag;`
      }
    };

    let snippetA = await runtimeA.create(code);
    let snippetB = await runtimeB.create(code);
    expect(snippetA.status).toBe('success');
    expect(snippetB.status).toBe('success');
    if (snippetA.status !== 'success' || snippetB.status !== 'success') return;

    let resA = await runtimeA.run({
      snippetId: snippetA.snippet.id,
      identity: { tenantId: 't', principalId: 'p' }
    });
    let resB = await runtimeB.run({
      snippetId: snippetB.snippet.id,
      identity: { tenantId: 't', principalId: 'p' }
    });

    expect(resA.status === 'success' && resA.value).toBe('runtime-A:A');
    expect(resB.status === 'success' && resB.value).toBe('runtime-B:B');

    // Cross-runtime execution fails closed with ServiceError.
    await expect(
      runtimeB.run({
        snippetId: snippetA.snippet.id,
        identity: { tenantId: 't', principalId: 'p' }
      })
    ).rejects.toBeInstanceOf(ServiceError);
  });

  it('forwards output schema validation failures as script errors and supports hybrid modules with public functions + source', async () => {
    let hybridModule = defineScriptModule({
      functions: {
        addOne: defineScriptFunction({
          args: [s.number()],
          result: s.number(),
          handle: ([n]) => n + 1
        })
      },
      source: `
        export default 'default-val';
        export let double = (n) => n * 2;
      `
    });

    let runtime = registerTestRuntime(
      defineScriptRuntime({
        id: 'test-hybrid-output',
        defaultVersion: '1',
        versions: {
          '1': {
            modules: {
              'std/hybrid': hybridModule
            },
            output: v.object({
              n: v.number(),
              def: v.string()
            })
          }
        }
      })
    );

    let good = await runtime.create({
      entry: '/main.ms',
      files: {
        '/main.ms': `
          import def, { addOne, double } from 'std/hybrid';
          return { n: double(addOne(4)), def };
        `
      }
    });
    expect(good.status).toBe('success');
    if (good.status !== 'success') return;

    let goodRun = await runtime.run({
      snippetId: good.snippet.id,
      identity: { tenantId: 't', principalId: 'p' }
    });
    expect(goodRun.status === 'success' && goodRun.value).toEqual({
      n: 10,
      def: 'default-val'
    });

    let badOutput = await runtime.create({
      entry: '/main.ms',
      files: {
        '/main.ms': `return { n: 'wrong-type', def: 123 };`
      }
    });
    expect(badOutput.status).toBe('success');
    if (badOutput.status !== 'success') return;

    let badRun = await runtime.run({
      snippetId: badOutput.snippet.id,
      identity: { tenantId: 't', principalId: 'p' }
    });
    expect(badRun.status).toBe('error');
    if (badRun.status === 'error') {
      expect(badRun.error.code).toBe('type');
      expect(badRun.error.phase).toBe('output');
    }
    expect(store.bufferScriptExecution).toHaveBeenCalledWith(
      expect.objectContaining({
        snippetOid: badOutput.snippet.oid,
        outcome: 'error'
      })
    );
  });

  it('fails fast on malformed stdlib modules or invalid runtime definitions', () => {
    expect(() =>
      registerTestRuntime(
        defineScriptRuntime({
          id: 'test-bad-stdlib',
          defaultVersion: '1',
          versions: {
            '1': {
              modules: {
                'broken/mod': defineScriptModule({
                  source: 'export let = ;'
                })
              }
            }
          }
        })
      )
    ).toThrow(/Invalid stdlib module/);

    expect(() =>
      registerTestRuntime(
        defineScriptRuntime({
          id: 'test-bad-default',
          defaultVersion: '1',
          versions: {
            '1': { status: 'deprecated' }
          }
        })
      )
    ).toThrow(/must have status "active"/);

    expect(() =>
      registerTestRuntime(
        defineScriptRuntime({
          id: 'test-cyclic-extends',
          defaultVersion: '1',
          versions: {
            '1': { extends: '2' },
            '2': { extends: '1' }
          }
        })
      )
    ).toThrow(/Cyclic runtime version inheritance/);
  });
});
