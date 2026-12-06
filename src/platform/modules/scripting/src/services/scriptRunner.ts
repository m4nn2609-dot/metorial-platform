import { internalServerError, notFoundError, ServiceError } from '@lowerdeck/error';
import { Service } from '@lowerdeck/service';
import type { ValidationType } from '@lowerdeck/validation';
import { db, type Instance, type Organization, type ScriptSnippet } from '@metorial/db';
import {
  decodeData,
  encodeBundle,
  encodeData,
  type Diagnostic,
  type ExecutionIdentity,
  type ExecutionMetrics,
  type InternalModuleSource,
  type Limits,
  type RunRequest,
  type ScriptingProfile,
  type WireValue
} from '@metorial/secure-scripting';
import {
  compileAndCacheProgram,
  getValidCachedProgram,
  normalizeVirtualFiles,
  type CompiledProgram
} from '../internal/astCache';
import { bufferScriptExecution } from '../internal/telemetryBuffer';
import { getRegisteredCapabilityMap, getScriptingEngine } from '../lib/engine';
import {
  isServiceFaultCode,
  toScriptExecutionError,
  type ScriptExecutionError,
  type ScriptRunResult
} from '../lib/types';

export type ResolvedScriptExecution = {
  profile: ScriptingProfile;
  capabilities?: readonly string[];
  capabilityMap?: ReadonlyMap<string, number | undefined>;
  internalModules?: readonly string[];
  internalModuleSources?: Readonly<Record<string, InternalModuleSource>>;
  limits?: Partial<Limits>;
  input?: WireValue;
  outputValidator?: ValidationType<any>;
  cleanup?: () => void;
};

let extractScriptFaultDiagnostic = (error: unknown, phase: string): Diagnostic | null => {
  if (
    error &&
    typeof error === 'object' &&
    'toDiagnostic' in error &&
    typeof (error as { toDiagnostic?: unknown }).toDiagnostic === 'function'
  ) {
    return (error as { toDiagnostic: (p?: string) => Diagnostic }).toDiagnostic(phase);
  }

  return null;
};

let toRunProgram = (compiled: CompiledProgram): RunRequest['program'] =>
  compiled.format === 'ast' ? { representation: compiled.bytes } : { bundle: compiled.bytes };

class ScriptRunnerServiceImpl {
  private async recordAndReturnError(d: {
    snippetOid: bigint;
    runtimeVersion: string;
    astCacheStatus: 'hit' | 'miss' | 'bypassed';
    error: ScriptExecutionError;
    metrics: ExecutionMetrics;
  }): Promise<ScriptRunResult> {
    await bufferScriptExecution({
      snippetOid: d.snippetOid,
      outcome: 'error',
      astCacheStatus: d.astCacheStatus,
      metrics: d.metrics,
      error: d.error
    });

    return {
      status: 'error',
      error: d.error,
      runtimeVersion: d.runtimeVersion,
      metrics: d.metrics
    };
  }

  async runSnippet(d: {
    snippetId: string;
    organization?: Pick<Organization, 'oid'>;
    instance?: Pick<Instance, 'oid'>;
    identity: ExecutionIdentity;
    input?: WireValue;
    capabilities?: readonly string[];
    internalModules?: readonly string[];
    limits?: Partial<Limits>;
    signal?: AbortSignal;
    resolveExecution?: (snippet: ScriptSnippet) => ResolvedScriptExecution;
  }): Promise<ScriptRunResult> {
    let started = performance.now();

    let snippet = await db.scriptSnippet.findFirst({
      where: {
        id: d.snippetId,
        status: 'active',
        ...(d.organization ? { organizationOid: d.organization.oid } : {}),
        ...(d.instance ? { instanceOid: d.instance.oid } : {})
      },
      include: { astCache: true }
    });
    if (!snippet) throw new ServiceError(notFoundError('script_snippet', d.snippetId));

    let resolved = d.resolveExecution ? d.resolveExecution(snippet) : undefined;

    try {
      let effectiveInput = resolved ? resolved.input : d.input;
      let effectiveCapabilities = resolved ? resolved.capabilities : d.capabilities;
      let effectiveCapabilityMap = resolved
        ? resolved.capabilityMap
        : getRegisteredCapabilityMap(d.capabilities);
      let effectiveInternalModules = resolved ? resolved.internalModules : d.internalModules;
      let effectiveInternalModuleSources = resolved?.internalModuleSources;
      let effectiveLimits = resolved ? resolved.limits : d.limits;
      let runner = resolved ? resolved.profile : getScriptingEngine();
      let runtimeVersion = snippet.runtimeVersion ?? '1';

      let encodedInput: Uint8Array | undefined;
      if (effectiveInput !== undefined) {
        try {
          encodedInput = encodeData(effectiveInput, effectiveLimits);
        } catch (error) {
          let diagnostic = extractScriptFaultDiagnostic(error, 'input');
          if (!diagnostic) throw error;

          return await this.recordAndReturnError({
            snippetOid: snippet.oid,
            runtimeVersion,
            astCacheStatus: 'bypassed',
            error: toScriptExecutionError(diagnostic),
            metrics: { wallMs: performance.now() - started }
          });
        }
      }

      let astCacheStatus: 'hit' | 'miss' | 'bypassed';
      let cachedFormat: 'ast' | 'bundle' | null = null;
      let program: RunRequest['program'];

      let cached = getValidCachedProgram({
        sourceHash: snippet.sourceHash,
        astCache: snippet.astCache
      });

      let requiresBundleForModules =
        effectiveInternalModules !== undefined && effectiveInternalModules.length > 0;

      if (requiresBundleForModules || d.internalModules !== undefined) {
        if (cached && cached.format === 'bundle') {
          astCacheStatus = 'hit';
          cachedFormat = 'bundle';
          program = { bundle: cached.bytes };
        } else if (effectiveInternalModuleSources !== undefined) {
          astCacheStatus = 'miss';

          let compiled = await compileAndCacheProgram({
            snippetOid: snippet.oid,
            snippetId: snippet.id,
            entry: snippet.entry,
            files: snippet.files,
            sourceHash: snippet.sourceHash,
            limits: effectiveLimits,
            capabilities: effectiveCapabilityMap,
            internalModules: effectiveInternalModuleSources
          });

          if (!compiled.ok) {
            return await this.recordAndReturnError({
              snippetOid: snippet.oid,
              runtimeVersion,
              astCacheStatus,
              error: compiled.error,
              metrics: { wallMs: performance.now() - started }
            });
          }

          program = toRunProgram(compiled);
        } else {
          astCacheStatus = 'bypassed';

          let normalized = normalizeVirtualFiles({
            entry: snippet.entry,
            files: snippet.files
          });
          if (!normalized.ok) {
            return await this.recordAndReturnError({
              snippetOid: snippet.oid,
              runtimeVersion,
              astCacheStatus,
              error: normalized.error,
              metrics: { wallMs: performance.now() - started }
            });
          }

          try {
            program = {
              bundle: encodeBundle(snippet.entry, normalized.entries, effectiveLimits)
            };
          } catch (error) {
            let diagnostic = extractScriptFaultDiagnostic(error, 'admission');
            if (!diagnostic) throw error;

            return await this.recordAndReturnError({
              snippetOid: snippet.oid,
              runtimeVersion,
              astCacheStatus,
              error: toScriptExecutionError(diagnostic),
              metrics: { wallMs: performance.now() - started }
            });
          }
        }
      } else if (cached) {
        astCacheStatus = 'hit';
        cachedFormat = cached.format;
        program = toRunProgram(cached);
      } else {
        astCacheStatus = 'miss';

        let compiled = await compileAndCacheProgram({
          snippetOid: snippet.oid,
          snippetId: snippet.id,
          entry: snippet.entry,
          files: snippet.files,
          sourceHash: snippet.sourceHash,
          limits: effectiveLimits,
          capabilities: effectiveCapabilityMap,
          internalModules: effectiveInternalModuleSources
        });

        if (!compiled.ok) {
          return await this.recordAndReturnError({
            snippetOid: snippet.oid,
            runtimeVersion,
            astCacheStatus,
            error: compiled.error,
            metrics: { wallMs: performance.now() - started }
          });
        }

        program = toRunProgram(compiled);
      }

      let baseRequest = {
        identity: d.identity,
        input: encodedInput,
        capabilities: effectiveCapabilities,
        internalModules:
          effectiveInternalModules && effectiveInternalModules.length > 0
            ? effectiveInternalModules
            : d.internalModules,
        limits: effectiveLimits,
        signal: d.signal
      };

      let result = await runner.execute({ ...baseRequest, program });

      // Self-heal once if cached bytes fail decoding/validation (e.g. corruption or format upgrade).
      let shouldSelfHeal =
        !result.ok &&
        astCacheStatus === 'hit' &&
        ((cachedFormat === 'ast' && result.diagnostic.code === 'representation') ||
          (cachedFormat === 'bundle' && result.diagnostic.code === 'admission'));

      if (shouldSelfHeal) {
        astCacheStatus = 'miss';

        let recompiled = await compileAndCacheProgram({
          snippetOid: snippet.oid,
          snippetId: snippet.id,
          entry: snippet.entry,
          files: snippet.files,
          sourceHash: snippet.sourceHash,
          limits: effectiveLimits,
          capabilities: effectiveCapabilityMap,
          internalModules: effectiveInternalModuleSources
        });

        if (!recompiled.ok) {
          return await this.recordAndReturnError({
            snippetOid: snippet.oid,
            runtimeVersion,
            astCacheStatus,
            error: recompiled.error,
            metrics: { wallMs: performance.now() - started }
          });
        }

        result = await runner.execute({
          ...baseRequest,
          program: toRunProgram(recompiled)
        });
      }

      if (!result.ok) {
        if (isServiceFaultCode(result.diagnostic.code)) {
          throw new ServiceError(
            internalServerError({
              message: result.diagnostic.message
            })
          );
        }

        return await this.recordAndReturnError({
          snippetOid: snippet.oid,
          runtimeVersion,
          astCacheStatus,
          error: toScriptExecutionError(result.diagnostic),
          metrics: result.metrics
        });
      }

      let value = 'output' in result ? decodeData(result.output, effectiveLimits) : undefined;

      if (resolved?.outputValidator) {
        let outputValidation = resolved.outputValidator.validate(value);
        if (!outputValidation.success) {
          let details = outputValidation.errors
            .map(err =>
              err.path?.length ? `${err.path.join('.')}: ${err.message}` : err.message
            )
            .join('; ');

          return await this.recordAndReturnError({
            snippetOid: snippet.oid,
            runtimeVersion,
            astCacheStatus,
            error: {
              code: 'type',
              phase: 'output',
              message: `Script output failed validation: ${details}`
            },
            metrics: result.metrics
          });
        }

        value = outputValidation.value;
      }

      await bufferScriptExecution({
        snippetOid: snippet.oid,
        outcome: 'success',
        astCacheStatus,
        metrics: result.metrics
      });

      return {
        status: 'success',
        value,
        runtimeVersion,
        metrics: result.metrics
      };
    } finally {
      resolved?.cleanup?.();
    }
  }
}

export let scriptRunnerService = Service.create(
  'scriptRunnerService',
  () => new ScriptRunnerServiceImpl()
).build();
