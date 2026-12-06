import { badRequestError, ServiceError } from '@lowerdeck/error';
import type { ScriptSnippet } from '@metorial/db';
import type { Limits, WireValue } from '@metorial/secure-scripting';
import { randomUUID } from 'node:crypto';
import { compileAndVerifyScript } from '../internal/astCache';
import {
  compileAndRegisterRuntime,
  type CompiledRuntimeVersion
} from '../internal/runtimeRegistry';
import { scriptRunnerService } from '../services/scriptRunner';
import { scriptSnippetService } from '../services/scriptSnippet';
import type {
  PinnedScriptRuntime,
  ScriptFunctionDefinition,
  ScriptModuleDefinition,
  ScriptRuntime,
  ScriptRuntimeDescription,
  ScriptRuntimeVersionDescription,
  ScriptRuntimeVersionSpec,
  ScriptVerifyResult
} from './runtimeTypes';
import type { ScriptSchemaNode } from './schema';

export let defineScriptFunction = <
  TContext = any,
  const TArgs extends readonly ScriptSchemaNode<any>[] = readonly ScriptSchemaNode<any>[],
  TResult extends ScriptSchemaNode<any> = ScriptSchemaNode<any>,
  TErrors extends Readonly<Record<string, string>> = Readonly<Record<string, string>>
>(
  definition: Omit<ScriptFunctionDefinition<TContext, TArgs, TResult, TErrors>, '__kind'>
): ScriptFunctionDefinition<TContext, TArgs, TResult, TErrors> => ({
  __kind: 'script_function',
  ...definition
});

export let defineScriptModule = <TContext = any>(
  definition: Omit<ScriptModuleDefinition<TContext>, '__kind'>
): ScriptModuleDefinition<TContext> => ({
  __kind: 'script_module',
  ...definition
});

let assertSnippetBelongsToRuntime = (
  snippet: Pick<ScriptSnippet, 'id' | 'runtime'>,
  runtimeId: string
) => {
  if (snippet.runtime !== runtimeId) {
    throw new ServiceError(
      badRequestError({
        message: `Script snippet "${snippet.id}" belongs to runtime "${snippet.runtime}", not "${runtimeId}"`
      })
    );
  }
};

let assertVersionUsable = (
  runtimeId: string,
  versionKey: string,
  compiledVersion: CompiledRuntimeVersion | undefined,
  action: 'create' | 'verify' | 'update' | 'migrate' | 'run'
): CompiledRuntimeVersion => {
  if (!compiledVersion || compiledVersion.status === 'sunset') {
    let hint =
      action === 'update'
        ? 'Migrate the snippet to an active runtime version to update it.'
        : 'Use an active runtime version instead.';

    throw new ServiceError(
      badRequestError({
        message: `Runtime version "${runtimeId}@${versionKey}" is sunset and unavailable`,
        hint
      })
    );
  }

  if ((action === 'create' || action === 'migrate') && compiledVersion.status !== 'active') {
    throw new ServiceError(
      badRequestError({
        message: `Runtime version "${runtimeId}@${versionKey}" is ${compiledVersion.status} and cannot be used for ${action === 'create' ? 'new scripts' : 'migration'}`,
        hint: 'Only active runtime versions can be used.'
      })
    );
  }

  return compiledVersion;
};

let mergeLimits = (
  base?: Partial<Limits>,
  override?: Partial<Limits>
): Partial<Limits> | undefined => {
  if (!base && !override) return undefined;
  return { ...(base ?? {}), ...(override ?? {}) };
};

export let defineScriptRuntime = <
  TContext = undefined,
  TVersions extends Record<string, ScriptRuntimeVersionSpec<TContext, any, any>> = Record<
    string,
    ScriptRuntimeVersionSpec<TContext, any, any>
  >
>(config: {
  id: string;
  description?: string;
  defaultVersion: keyof TVersions & string;
  versions: TVersions;
}): ScriptRuntime<TContext, TVersions> => {
  let compiled = compileAndRegisterRuntime(config);
  type VersionKey = keyof TVersions & string;

  let verify = (d: {
    entry: string;
    files: Record<string, string>;
    version?: VersionKey;
  }): ScriptVerifyResult => {
    let targetVersion = d.version ?? (compiled.defaultVersion as VersionKey);
    let version = assertVersionUsable(
      compiled.id,
      targetVersion,
      compiled.versions.get(targetVersion),
      'verify'
    );

    let result = compileAndVerifyScript({
      entry: d.entry,
      files: d.files,
      limits: version.limits,
      capabilities: version.capabilityArityMap,
      internalModules: version.internalModuleSources
    });

    return result.ok ? { status: 'valid' } : { status: 'error', error: result.error };
  };

  let create: ScriptRuntime<TContext, TVersions>['create'] = async d => {
    let targetVersion = d.version ?? (compiled.defaultVersion as VersionKey);
    let version = assertVersionUsable(
      compiled.id,
      targetVersion,
      compiled.versions.get(targetVersion),
      'create'
    );

    return await scriptSnippetService.createSnippet({
      organization: d.organization,
      instance: d.instance,
      input: {
        name: d.name,
        description: d.description,
        runtime: compiled.id,
        runtimeVersion: targetVersion,
        entry: d.entry,
        files: d.files,
        metadata: d.metadata
      },
      capabilityMap: version.capabilityArityMap,
      internalModules: version.internalModuleSources,
      limits: version.limits
    });
  };

  let update: ScriptRuntime<TContext, TVersions>['update'] = async d => {
    assertSnippetBelongsToRuntime(d.snippet, compiled.id);

    let isMigrating = d.version !== undefined && d.version !== d.snippet.runtimeVersion;
    let targetVersion = d.version ?? d.snippet.runtimeVersion;
    let version = assertVersionUsable(
      compiled.id,
      targetVersion,
      compiled.versions.get(targetVersion),
      isMigrating ? 'migrate' : 'update'
    );

    return await scriptSnippetService.updateSnippet({
      snippet: d.snippet,
      input: {
        name: d.name,
        description: d.description,
        runtimeVersion: d.version,
        entry: d.entry,
        files: d.files,
        metadata: d.metadata
      },
      capabilityMap: version.capabilityArityMap,
      internalModules: version.internalModuleSources,
      limits: version.limits
    });
  };

  let run: ScriptRuntime<TContext, TVersions>['run'] = async d => {
    let executionId = d.identity.executionId ?? randomUUID();

    return await scriptRunnerService.runSnippet({
      snippetId: d.snippetId,
      organization: d.organization,
      instance: d.instance,
      identity: {
        executionId,
        tenantId: d.identity.tenantId,
        principalId: d.identity.principalId
      },
      signal: d.signal,
      resolveExecution: snippet => {
        assertSnippetBelongsToRuntime(snippet, compiled.id);

        let version = assertVersionUsable(
          compiled.id,
          snippet.runtimeVersion,
          compiled.versions.get(snippet.runtimeVersion),
          'run'
        );

        if (
          d.allowedVersions &&
          !d.allowedVersions.includes(snippet.runtimeVersion as VersionKey)
        ) {
          throw new ServiceError(
            badRequestError({
              message: `Runtime version "${compiled.id}@${snippet.runtimeVersion}" is not allowed for this execution`
            })
          );
        }

        let validatedInput: unknown = d.input;
        if (version.inputValidator) {
          let inputValidation = version.inputValidator.validate(d.input);
          if (!inputValidation.success) {
            let details = inputValidation.errors
              .map(err =>
                err.path?.length ? `${err.path.join('.')}: ${err.message}` : err.message
              )
              .join('; ');

            throw new ServiceError(
              badRequestError({
                message: `Invalid script input for "${compiled.id}@${snippet.runtimeVersion}": ${details}`
              })
            );
          }

          validatedInput = inputValidation.value;
        }

        let cleanup = version.bindContext(executionId, (d as { context?: unknown }).context);

        return {
          profile: version.getProfile(),
          capabilities: version.capabilityNames,
          capabilityMap: version.capabilityArityMap,
          internalModules: version.internalModuleNames,
          internalModuleSources: version.internalModuleSources,
          limits: mergeLimits(version.limits, d.limits),
          input: validatedInput as WireValue | undefined,
          outputValidator: version.outputValidator,
          cleanup
        };
      }
    });
  };

  let describe = (
    version?: VersionKey
  ): ScriptRuntimeDescription | ScriptRuntimeVersionDescription => {
    if (version === undefined) return compiled.describe;

    let target = compiled.versions.get(version);
    if (!target) {
      throw new ServiceError(
        badRequestError({
          message: `Runtime version "${compiled.id}@${version}" is not declared`
        })
      );
    }

    return target.describe;
  };

  let runtime: ScriptRuntime<TContext, TVersions> = {
    id: compiled.id,
    description: compiled.description,
    defaultVersion: compiled.defaultVersion as VersionKey,
    versions: [...compiled.versions.keys()] as VersionKey[],

    verify,
    create,
    update,

    get: async d =>
      await scriptSnippetService.getSnippetById({
        ...d,
        runtime: compiled.id
      }),

    list: async d =>
      await scriptSnippetService.listSnippets({
        runtime: compiled.id,
        runtimeVersions: d?.versions,
        organization: d?.organization,
        instance: d?.instance,
        statuses: d?.statuses,
        snippetIds: d?.snippetIds
      }),

    archive: async d => {
      assertSnippetBelongsToRuntime(d.snippet, compiled.id);
      return await scriptSnippetService.archiveSnippet({ snippet: d.snippet });
    },

    run,

    listUsage: async d => await scriptSnippetService.listUsageBuckets(d),
    listErrors: async d => await scriptSnippetService.listErrorSamples(d),
    listErrorOccurrences: async d => await scriptSnippetService.listErrorOccurrences(d),

    version: <V extends VersionKey>(
      versionKey: V
    ): PinnedScriptRuntime<TContext, TVersions[V], V> => {
      let target = compiled.versions.get(versionKey);
      if (!target) {
        throw new ServiceError(
          badRequestError({
            message: `Runtime version "${compiled.id}@${versionKey}" is not declared`
          })
        );
      }

      return {
        id: compiled.id,
        version: versionKey,
        status: target.status,
        verify: d => verify({ ...d, version: versionKey }),
        create: d => create({ ...d, version: versionKey }),
        run: d =>
          run({
            ...(d as any),
            allowedVersions: [versionKey]
          }),
        describe: () => target.describe
      };
    },

    describe
  };

  return runtime;
};
