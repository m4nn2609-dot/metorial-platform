import { ServiceError } from '@lowerdeck/error';
import { encodeBundle, encodeData } from '@metorial/secure-scripting';
import { parse, serializeProgram } from '@metorial/secure-scripting/language';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SCRIPT_AST_FORMAT_VERSION } from '../src/constants';
import { computeSourceHash } from '../src/lib/bucket';

let mocks = vi.hoisted(() => ({
  db: {
    scriptSnippet: {
      findFirst: vi.fn(),
      update: vi.fn()
    },
    scriptAstCache: {
      upsert: vi.fn(),
      update: vi.fn()
    }
  },
  execute: vi.fn(),
  bufferScriptExecution: vi.fn()
}));

vi.mock('@metorial/db', () => ({
  db: mocks.db,
  withUniqueConstraintRecovery: vi.fn(
    async (primary: () => Promise<unknown>) => await primary()
  )
}));

vi.mock('../src/lib/engine', () => ({
  getRegisteredCapabilityMap: () => new Map(),
  getScriptingEngine: () => ({
    execute: mocks.execute,
    close: vi.fn(),
    registerInternalModule: vi.fn(),
    replaceInternalModule: vi.fn(),
    removeInternalModule: vi.fn()
  })
}));

vi.mock('../src/internal/telemetryBuffer', () => ({
  bufferScriptExecution: mocks.bufferScriptExecution
}));

import { scriptRunnerService } from '../src/services/scriptRunner';

let identity = {
  executionId: 'exec_1',
  tenantId: 'ten_1',
  principalId: 'usr_1'
};

let compileAstBytes = (source: string) => {
  let parsed = parse(source);
  if (!parsed.ok) throw new Error('expected valid test script');
  return serializeProgram(parsed.program);
};

describe('scriptRunnerService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('executes warm single-file AST cache hit with zero DB writes and returns decoded value', async () => {
    let files = { '/main.ms': 'return input.n * 2;' };
    let sourceHash = computeSourceHash({ entry: '/main.ms', files });
    let astBytes = compileAstBytes(files['/main.ms']);

    mocks.db.scriptSnippet.findFirst.mockResolvedValue({
      oid: 10n,
      id: 'scsn_warm',
      status: 'active',
      entry: '/main.ms',
      files,
      sourceHash,
      astCache: {
        oid: 100n,
        snippetOid: 10n,
        format: 'ast',
        sourceHash,
        astVersion: SCRIPT_AST_FORMAT_VERSION,
        ast: Buffer.from(astBytes),
        astBytes: astBytes.byteLength,
        lastUsedAt: new Date()
      }
    });

    mocks.execute.mockResolvedValue({
      ok: true,
      output: encodeData(42),
      metrics: { wallMs: 5, fuelConsumed: 120 }
    });

    let result = await scriptRunnerService.runSnippet({
      snippetId: 'scsn_warm',
      identity,
      input: { n: 21 }
    });

    expect(result).toEqual({
      status: 'success',
      value: 42,
      runtimeVersion: '1',
      metrics: { wallMs: 5, fuelConsumed: 120 }
    });
    expect(mocks.db.scriptAstCache.upsert).not.toHaveBeenCalled();
    expect(mocks.db.scriptAstCache.update).not.toHaveBeenCalled();
    expect(mocks.db.scriptSnippet.update).not.toHaveBeenCalled();
    expect(mocks.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        program: { representation: expect.any(Uint8Array) }
      })
    );
    expect(mocks.bufferScriptExecution).toHaveBeenCalledWith(
      expect.objectContaining({
        snippetOid: 10n,
        outcome: 'success',
        astCacheStatus: 'hit'
      })
    );
  });

  it('executes warm multi-file bundle cache hit with zero DB writes', async () => {
    let files = {
      '/main.ms': 'import { double } from "./math"; return double(input.n);',
      '/math.ms': 'export let double = n => n * 2;'
    };
    let sourceHash = computeSourceHash({ entry: '/main.ms', files });
    let bundleBytes = encodeBundle('/main.ms', Object.entries(files));

    mocks.db.scriptSnippet.findFirst.mockResolvedValue({
      oid: 101n,
      id: 'scsn_bundle_warm',
      status: 'active',
      entry: '/main.ms',
      files,
      sourceHash,
      astCache: {
        oid: 200n,
        snippetOid: 101n,
        format: 'bundle',
        sourceHash,
        astVersion: SCRIPT_AST_FORMAT_VERSION,
        ast: Buffer.from(bundleBytes),
        astBytes: bundleBytes.byteLength,
        lastUsedAt: new Date()
      }
    });

    mocks.execute.mockResolvedValue({
      ok: true,
      output: encodeData(84),
      metrics: { wallMs: 6 }
    });

    let result = await scriptRunnerService.runSnippet({
      snippetId: 'scsn_bundle_warm',
      identity,
      input: { n: 42 }
    });

    expect(result).toEqual({
      status: 'success',
      value: 84,
      runtimeVersion: '1',
      metrics: { wallMs: 6 }
    });
    expect(mocks.db.scriptAstCache.upsert).not.toHaveBeenCalled();
    expect(mocks.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        program: { bundle: expect.any(Uint8Array) }
      })
    );
  });

  it('compiles and caches AST on cache miss (single-file) and bundle (multi-file)', async () => {
    let files = {
      '/main.ms': 'import { msg } from "./msg"; return msg;',
      '/msg.ms': 'export let msg = "hello";'
    };
    let sourceHash = computeSourceHash({ entry: '/main.ms', files });

    mocks.db.scriptSnippet.findFirst.mockResolvedValue({
      oid: 11n,
      id: 'scsn_cold',
      status: 'active',
      entry: '/main.ms',
      files,
      sourceHash,
      astCache: null
    });
    mocks.db.scriptAstCache.upsert.mockResolvedValue({});
    mocks.execute.mockResolvedValue({
      ok: true,
      output: encodeData('hello'),
      metrics: { wallMs: 8 }
    });

    let result = await scriptRunnerService.runSnippet({
      snippetId: 'scsn_cold',
      identity
    });

    expect(result).toEqual({
      status: 'success',
      value: 'hello',
      runtimeVersion: '1',
      metrics: { wallMs: 8 }
    });
    expect(mocks.db.scriptAstCache.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ format: 'bundle' })
      })
    );
    expect(mocks.bufferScriptExecution).toHaveBeenCalledWith(
      expect.objectContaining({
        snippetOid: 11n,
        outcome: 'success',
        astCacheStatus: 'miss'
      })
    );
  });

  it('returns undefined value when guest script returns undefined', async () => {
    let files = { '/main.ms': 'let x = 1;' };
    let sourceHash = computeSourceHash({ entry: '/main.ms', files });
    let astBytes = compileAstBytes(files['/main.ms']);

    mocks.db.scriptSnippet.findFirst.mockResolvedValue({
      oid: 12n,
      id: 'scsn_undef',
      status: 'active',
      entry: '/main.ms',
      files,
      sourceHash,
      astCache: {
        oid: 101n,
        snippetOid: 12n,
        format: 'ast',
        sourceHash,
        astVersion: SCRIPT_AST_FORMAT_VERSION,
        ast: Buffer.from(astBytes),
        astBytes: astBytes.byteLength,
        lastUsedAt: new Date()
      }
    });
    mocks.execute.mockResolvedValue({
      ok: true,
      resultKind: 'undefined',
      metrics: { wallMs: 2 }
    });

    let result = await scriptRunnerService.runSnippet({
      snippetId: 'scsn_undef',
      identity
    });

    expect(result).toEqual({
      status: 'success',
      value: undefined,
      runtimeVersion: '1',
      metrics: { wallMs: 2 }
    });
  });

  it('forwards runtime errors via return type and records error telemetry', async () => {
    let files = { '/main.ms': 'throw new Error("bad input");' };
    let sourceHash = computeSourceHash({ entry: '/main.ms', files });
    let astBytes = compileAstBytes(files['/main.ms']);

    mocks.db.scriptSnippet.findFirst.mockResolvedValue({
      oid: 13n,
      id: 'scsn_err',
      status: 'active',
      entry: '/main.ms',
      files,
      sourceHash,
      astCache: {
        oid: 102n,
        snippetOid: 13n,
        format: 'ast',
        sourceHash,
        astVersion: SCRIPT_AST_FORMAT_VERSION,
        ast: Buffer.from(astBytes),
        astBytes: astBytes.byteLength,
        lastUsedAt: new Date()
      }
    });
    mocks.execute.mockResolvedValue({
      ok: false,
      diagnostic: {
        code: 'guest_throw',
        phase: 'runtime',
        message: 'Uncaught guest exception',
        catchable: true
      },
      metrics: { wallMs: 4 }
    });

    let result = await scriptRunnerService.runSnippet({
      snippetId: 'scsn_err',
      identity
    });

    expect(result).toEqual({
      status: 'error',
      error: {
        code: 'guest_throw',
        phase: 'runtime',
        message: 'Uncaught guest exception',
        catchable: true
      },
      runtimeVersion: '1',
      metrics: { wallMs: 4 }
    });
    expect(mocks.bufferScriptExecution).toHaveBeenCalledWith(
      expect.objectContaining({
        snippetOid: 13n,
        outcome: 'error',
        error: expect.objectContaining({ code: 'guest_throw' })
      })
    );
  });

  it('self-heals once if a cached AST fails with representation error', async () => {
    let files = { '/main.ms': 'return 7;' };
    let sourceHash = computeSourceHash({ entry: '/main.ms', files });

    mocks.db.scriptSnippet.findFirst.mockResolvedValue({
      oid: 15n,
      id: 'scsn_heal',
      status: 'active',
      entry: '/main.ms',
      files,
      sourceHash,
      astCache: {
        oid: 103n,
        snippetOid: 15n,
        format: 'ast',
        sourceHash,
        astVersion: SCRIPT_AST_FORMAT_VERSION,
        ast: Buffer.from([1, 2, 3]),
        astBytes: 3,
        lastUsedAt: new Date()
      }
    });
    mocks.db.scriptAstCache.upsert.mockResolvedValue({});
    mocks.execute
      .mockResolvedValueOnce({
        ok: false,
        diagnostic: { code: 'representation', phase: 'validation', message: 'Invalid AST' },
        metrics: { wallMs: 1 }
      })
      .mockResolvedValueOnce({
        ok: true,
        output: encodeData(7),
        metrics: { wallMs: 3 }
      });

    let result = await scriptRunnerService.runSnippet({
      snippetId: 'scsn_heal',
      identity
    });

    expect(result).toEqual({
      status: 'success',
      value: 7,
      runtimeVersion: '1',
      metrics: { wallMs: 3 }
    });
    expect(mocks.db.scriptAstCache.upsert).toHaveBeenCalledTimes(1);
    expect(mocks.execute).toHaveBeenCalledTimes(2);
  });

  it('throws ServiceError when snippet is missing', async () => {
    mocks.db.scriptSnippet.findFirst.mockResolvedValue(null);

    await expect(
      scriptRunnerService.runSnippet({ snippetId: 'scsn_missing', identity })
    ).rejects.toBeInstanceOf(ServiceError);
  });

  it('propagates database errors as thrown exceptions', async () => {
    mocks.db.scriptSnippet.findFirst.mockRejectedValue(new Error('connection reset'));

    await expect(
      scriptRunnerService.runSnippet({ snippetId: 'scsn_db_err', identity })
    ).rejects.toThrow('connection reset');
  });

  it('throws ServiceError for internal/isolation engine failures', async () => {
    let files = { '/main.ms': 'return 1;' };
    let sourceHash = computeSourceHash({ entry: '/main.ms', files });
    let astBytes = compileAstBytes(files['/main.ms']);

    mocks.db.scriptSnippet.findFirst.mockResolvedValue({
      oid: 16n,
      id: 'scsn_iso',
      status: 'active',
      entry: '/main.ms',
      files,
      sourceHash,
      astCache: {
        oid: 104n,
        snippetOid: 16n,
        format: 'ast',
        sourceHash,
        astVersion: SCRIPT_AST_FORMAT_VERSION,
        ast: Buffer.from(astBytes),
        astBytes: astBytes.byteLength,
        lastUsedAt: new Date()
      }
    });
    mocks.execute.mockResolvedValue({
      ok: false,
      diagnostic: { code: 'isolation', phase: 'worker', message: 'Worker crashed' },
      metrics: { wallMs: 10 }
    });

    await expect(
      scriptRunnerService.runSnippet({ snippetId: 'scsn_iso', identity })
    ).rejects.toMatchObject({
      data: expect.objectContaining({ status: 500 })
    });
    expect(mocks.bufferScriptExecution).not.toHaveBeenCalled();
  });

  it('uses bundle encoding when internalModules are requested on an AST-cached snippet', async () => {
    let files = { '/main.ms': 'import { a } from "@shared/lib"; return a;' };
    let sourceHash = computeSourceHash({ entry: '/main.ms', files });

    mocks.db.scriptSnippet.findFirst.mockResolvedValue({
      oid: 17n,
      id: 'scsn_mod',
      status: 'active',
      entry: '/main.ms',
      files,
      sourceHash,
      astCache: null
    });
    mocks.execute.mockResolvedValue({
      ok: true,
      output: encodeData(123),
      metrics: { wallMs: 6 }
    });

    let result = await scriptRunnerService.runSnippet({
      snippetId: 'scsn_mod',
      identity,
      internalModules: ['@shared/lib']
    });

    expect(result).toEqual({
      status: 'success',
      value: 123,
      runtimeVersion: '1',
      metrics: { wallMs: 6 }
    });
    expect(mocks.db.scriptAstCache.upsert).not.toHaveBeenCalled();
    expect(mocks.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        program: { bundle: expect.any(Uint8Array) },
        internalModules: ['@shared/lib']
      })
    );
    expect(mocks.bufferScriptExecution).toHaveBeenCalledWith(
      expect.objectContaining({
        astCacheStatus: 'bypassed'
      })
    );
  });
});
