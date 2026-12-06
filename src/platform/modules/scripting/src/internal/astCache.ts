import {
  db,
  withUniqueConstraintRecovery,
  type ScriptAstCache,
  type ScriptAstCacheFormat
} from '@metorial/db';
import {
  encodeBundle,
  type BundleSource,
  type Diagnostic,
  type InternalModuleSource,
  type Limits
} from '@metorial/secure-scripting';
import {
  parse,
  serializeProgram,
  validate,
  validateBundle
} from '@metorial/secure-scripting/language';
import { SCRIPT_AST_FORMAT_VERSION } from '../constants';
import { toScriptExecutionError, type ScriptExecutionError } from '../lib/types';

export type CompiledProgram = {
  format: ScriptAstCacheFormat;
  bytes: Uint8Array;
};

export type CompiledScriptResult =
  | ({ ok: true } & CompiledProgram)
  | {
      ok: false;
      error: ScriptExecutionError;
    };

let inflightCompiles = new Map<string, Promise<CompiledScriptResult>>();

let extractScriptFault = (error: unknown, phase: string): ScriptExecutionError | null => {
  if (
    error &&
    typeof error === 'object' &&
    'toDiagnostic' in error &&
    typeof (error as { toDiagnostic?: unknown }).toDiagnostic === 'function'
  ) {
    let diagnostic = (error as { toDiagnostic: (p?: string) => Diagnostic }).toDiagnostic(
      phase
    );
    return toScriptExecutionError(diagnostic);
  }

  return null;
};

export let normalizeVirtualFiles = (d: {
  entry: string;
  files: Record<string, string>;
}):
  | { ok: true; entries: BundleSource[]; files: Record<string, string> }
  | { ok: false; error: ScriptExecutionError } => {
  if (typeof d.entry !== 'string' || !d.entry.length) {
    return {
      ok: false,
      error: {
        code: 'admission',
        phase: 'admission',
        message: 'Script entry path must be a non-empty string'
      }
    };
  }

  if (typeof d.files !== 'object' || d.files === null || Array.isArray(d.files)) {
    return {
      ok: false,
      error: {
        code: 'admission',
        phase: 'admission',
        message: 'Script files must be a map of virtual file paths to source strings'
      }
    };
  }

  let keys = Object.keys(d.files).sort();
  if (!keys.length) {
    return {
      ok: false,
      error: {
        code: 'admission',
        phase: 'admission',
        message: 'Script must contain at least one virtual file'
      }
    };
  }

  if (!Object.hasOwn(d.files, d.entry)) {
    return {
      ok: false,
      error: {
        code: 'admission',
        phase: 'admission',
        message: `Entry file "${d.entry}" was not found in files`
      }
    };
  }

  let normalizedFiles: Record<string, string> = {};
  let entries: BundleSource[] = [];

  for (let path of keys) {
    let content = d.files[path];
    if (typeof content !== 'string') {
      return {
        ok: false,
        error: {
          code: 'admission',
          phase: 'admission',
          message: `Virtual file "${path}" content must be a string`
        }
      };
    }

    normalizedFiles[path] = content;
    entries.push([path, content]);
  }

  return { ok: true, entries, files: normalizedFiles };
};

export let compileAndVerifyScript = (d: {
  entry: string;
  files: Record<string, string>;
  limits?: Partial<Limits>;
  capabilities?: ReadonlyMap<string, number | undefined>;
  internalModules?: Readonly<Record<string, InternalModuleSource>>;
}): CompiledScriptResult => {
  let normalized = normalizeVirtualFiles({ entry: d.entry, files: d.files });
  if (!normalized.ok) return normalized;

  let bundleBytes: Uint8Array;
  try {
    bundleBytes = encodeBundle(d.entry, normalized.entries, d.limits);
  } catch (error) {
    let fault = extractScriptFault(error, 'admission');
    if (fault) return { ok: false, error: fault };
    throw error;
  }

  let hasInternalModules =
    d.internalModules !== undefined && Object.keys(d.internalModules).length > 0;
  let isSingleNonCjs =
    !hasInternalModules && normalized.entries.length === 1 && !d.entry.endsWith('.cjs');

  if (isSingleNonCjs) {
    let entrySource = normalized.files[d.entry]!;
    let parsed = parse(entrySource, { limits: d.limits });

    if (parsed.ok) {
      let astBytes: Uint8Array;
      try {
        astBytes = serializeProgram(parsed.program, { limits: d.limits });
      } catch (error) {
        let fault = extractScriptFault(error, 'parse');
        if (fault) return { ok: false, error: fault };
        throw error;
      }

      let validated = validate(astBytes, {
        limits: d.limits,
        capabilities: d.capabilities
      });
      if (!validated.ok) {
        return { ok: false, error: toScriptExecutionError(validated.diagnostic) };
      }

      return { ok: true, format: 'ast', bytes: astBytes };
    }
  }

  let linked = validateBundle(bundleBytes, {
    limits: d.limits,
    capabilities: d.capabilities,
    internalModules: hasInternalModules ? d.internalModules : undefined
  });
  if (!linked.ok) {
    return { ok: false, error: toScriptExecutionError(linked.diagnostic) };
  }

  return { ok: true, format: 'bundle', bytes: bundleBytes };
};

export let getValidCachedProgram = (d: {
  sourceHash: string;
  astCache: ScriptAstCache | null;
}): CompiledProgram | null => {
  if (!d.astCache) return null;
  if (d.astCache.sourceHash !== d.sourceHash) return null;
  if (d.astCache.astVersion !== SCRIPT_AST_FORMAT_VERSION) return null;

  return {
    format: d.astCache.format,
    bytes: new Uint8Array(d.astCache.ast)
  };
};

let compileAndPersistProgram = async (d: {
  snippetOid: bigint;
  entry: string;
  files: Record<string, string>;
  sourceHash: string;
  limits?: Partial<Limits>;
  capabilities?: ReadonlyMap<string, number | undefined>;
  internalModules?: Readonly<Record<string, InternalModuleSource>>;
}): Promise<CompiledScriptResult> => {
  let compiled = compileAndVerifyScript({
    entry: d.entry,
    files: d.files,
    limits: d.limits,
    capabilities: d.capabilities,
    internalModules: d.internalModules
  });
  if (!compiled.ok) return compiled;

  let now = new Date();
  let astBuffer = Buffer.from(compiled.bytes);

  await withUniqueConstraintRecovery(
    () =>
      db.scriptAstCache.upsert({
        where: { snippetOid: d.snippetOid },
        create: {
          snippetOid: d.snippetOid,
          format: compiled.format,
          sourceHash: d.sourceHash,
          astVersion: SCRIPT_AST_FORMAT_VERSION,
          ast: astBuffer,
          astBytes: compiled.bytes.byteLength,
          lastUsedAt: now
        },
        update: {
          format: compiled.format,
          sourceHash: d.sourceHash,
          astVersion: SCRIPT_AST_FORMAT_VERSION,
          ast: astBuffer,
          astBytes: compiled.bytes.byteLength,
          lastUsedAt: now
        }
      }),
    () =>
      db.scriptAstCache.update({
        where: { snippetOid: d.snippetOid },
        data: {
          format: compiled.format,
          sourceHash: d.sourceHash,
          astVersion: SCRIPT_AST_FORMAT_VERSION,
          ast: astBuffer,
          astBytes: compiled.bytes.byteLength,
          lastUsedAt: now
        }
      })
  );

  return compiled;
};

export let compileAndCacheProgram = async (d: {
  snippetOid: bigint;
  snippetId: string;
  entry: string;
  files: Record<string, string>;
  sourceHash: string;
  limits?: Partial<Limits>;
  capabilities?: ReadonlyMap<string, number | undefined>;
  internalModules?: Readonly<Record<string, InternalModuleSource>>;
}): Promise<CompiledScriptResult> => {
  let key = `${d.snippetId}:${d.sourceHash}`;
  let existing = inflightCompiles.get(key);
  if (existing) return await existing;

  let promise = compileAndPersistProgram(d).finally(() => {
    if (inflightCompiles.get(key) === promise) inflightCompiles.delete(key);
  });

  inflightCompiles.set(key, promise);
  return await promise;
};
