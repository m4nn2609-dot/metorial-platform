import { badRequestError, ServiceError } from '@lowerdeck/error';
import type { ValidationType } from '@lowerdeck/validation';
import {
  capabilityFailure,
  defaultLimits,
  encodeBundle,
  type BundleSource,
  type CapabilityDefinition,
  type InternalModuleSource,
  type Limits,
  type ScriptingProfile,
  type WireValue
} from '@metorial/secure-scripting';
import { validateBundle } from '@metorial/secure-scripting/language';
import { createHash } from 'node:crypto';
import { getScriptingEngine, onScriptingEngineClose } from '../lib/engine';
import type {
  ScriptFunctionContext,
  ScriptFunctionDefinition,
  ScriptGlobalNamespace,
  ScriptGlobalsMap,
  ScriptModuleDefinition,
  ScriptRuntimeDescription,
  ScriptRuntimeVersionDescription,
  ScriptRuntimeVersionSpec,
  ScriptRuntimeVersionStatus
} from '../lib/runtimeTypes';
import { toWireSchema } from '../lib/schema';

let DEFAULT_MAX_CALLS = defaultLimits.externalCalls;
let DEFAULT_TIMEOUT_MS = defaultLimits.externalTimeoutMs;

let jsKeywords = new Set([
  'let',
  'if',
  'else',
  'while',
  'do',
  'for',
  'of',
  'break',
  'continue',
  'return',
  'true',
  'false',
  'null',
  'undefined',
  'var',
  'const',
  'function',
  'import',
  'export',
  'require',
  'eval',
  'Function',
  'new',
  'class',
  'extends',
  'this',
  'super',
  'async',
  'await',
  'yield',
  'try',
  'catch',
  'finally',
  'throw',
  'switch',
  'case',
  'default',
  'delete',
  'void',
  'typeof',
  'instanceof',
  'in',
  'with',
  'debugger',
  'globalThis',
  'process',
  'window',
  'Buffer',
  'Promise',
  'Proxy',
  'Reflect',
  'Infinity',
  'NaN'
]);

let identifierRegex = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
let moduleSegmentRegex = /^[A-Za-z0-9_-]+$/;

let isValidBindingIdentifier = (name: string) =>
  identifierRegex.test(name) && !jsKeywords.has(name);

let isValidModuleName = (name: string) => {
  if (!name.length || name.length > 128) return false;
  let scoped = name.startsWith('@');
  let parts = (scoped ? name.slice(1) : name).split('/');
  return (!scoped || parts.length > 1) && parts.every(part => moduleSegmentRegex.test(part));
};

let isScriptFunction = (value: unknown): value is ScriptFunctionDefinition<any> =>
  typeof value === 'object' &&
  value !== null &&
  (value as { __kind?: unknown }).__kind === 'script_function';

let hasDefaultExport = (source: string) => {
  let stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g, '""');

  return (
    /\bexport\s+default\b/.test(stripped) ||
    /\bexport\s*\{[^}]*\bas\s+default\b/.test(stripped)
  );
};

export type CompiledRuntimeVersion = {
  runtimeId: string;
  version: string;
  status: ScriptRuntimeVersionStatus;
  description?: string;
  capabilities: CapabilityDefinition[];
  capabilityNames: string[];
  capabilityArityMap: ReadonlyMap<string, number | undefined>;
  internalModuleSources: Record<string, InternalModuleSource>;
  internalModuleNames: string[];
  limits?: Partial<Limits>;
  inputValidator?: ValidationType<any>;
  outputValidator?: ValidationType<any>;
  describe: ScriptRuntimeVersionDescription;
  getProfile: () => ScriptingProfile;
  bindContext: (executionId: string, context: unknown) => () => void;
};

export type CompiledRuntime = {
  id: string;
  description?: string;
  defaultVersion: string;
  versions: Map<string, CompiledRuntimeVersion>;
  describe: ScriptRuntimeDescription;
};

let runtimeRegistry = new Map<string, CompiledRuntime>();
let activeContexts = new Map<string, unknown>();
let cachedProfiles = new Map<string, ScriptingProfile>();

onScriptingEngineClose(() => {
  cachedProfiles.clear();
});

let buildCapabilityDefinition = (
  capName: string,
  fn: ScriptFunctionDefinition<any>
): CapabilityDefinition => {
  let makeContext = (ctx: {
    executionId: string;
    tenantId: string;
    principalId: string;
    signal: AbortSignal;
    deadline: number;
  }): ScriptFunctionContext<any> => ({
    executionId: ctx.executionId,
    tenantId: ctx.tenantId,
    principalId: ctx.principalId,
    signal: ctx.signal,
    deadline: ctx.deadline,
    context: activeContexts.get(ctx.executionId),
    fail: (code: string) => capabilityFailure(code)
  });

  return {
    name: capName,
    args: fn.args.map(toWireSchema),
    result: toWireSchema(fn.result),
    maxCalls: fn.maxCalls ?? DEFAULT_MAX_CALLS,
    timeoutMs: fn.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    ...(fn.fuelCost !== undefined ? { fuelCost: fn.fuelCost } : {}),
    ...(fn.argumentBytes !== undefined ? { argumentBytes: fn.argumentBytes } : {}),
    ...(fn.responseBytes !== undefined ? { responseBytes: fn.responseBytes } : {}),
    ...(fn.ordinaryErrors !== undefined ? { ordinaryErrors: fn.ordinaryErrors } : {}),
    authorize: (args, ctx) =>
      fn.authorize ? fn.authorize(args as any, makeContext(ctx)) : true,
    handle: (args, ctx) => fn.handle(args as any, makeContext(ctx)) as Promise<WireValue>
  };
};

let mergeGlobals = (
  base: ScriptGlobalsMap<any>,
  override: ScriptGlobalsMap<any>
): ScriptGlobalsMap<any> => {
  let merged: ScriptGlobalsMap<any> = { ...base };

  for (let [key, value] of Object.entries(override)) {
    if (value === null) {
      delete merged[key];
      continue;
    }

    let existing = merged[key];
    if (
      existing &&
      !isScriptFunction(existing) &&
      !isScriptFunction(value) &&
      typeof existing === 'object' &&
      typeof value === 'object'
    ) {
      merged[key] = mergeGlobals(
        existing as ScriptGlobalsMap<any>,
        value as ScriptGlobalsMap<any>
      ) as ScriptGlobalNamespace<any>;
    } else {
      merged[key] = value;
    }
  }

  return merged;
};

let flattenGlobals = (
  globals: ScriptGlobalsMap<any>,
  prefix = ''
): Array<{ name: string; fn: ScriptFunctionDefinition<any> }> => {
  let out: Array<{ name: string; fn: ScriptFunctionDefinition<any> }> = [];

  for (let [key, value] of Object.entries(globals)) {
    if (value === null || value === undefined) continue;
    let fullName = prefix ? `${prefix}.${key}` : key;

    if (isScriptFunction(value)) {
      out.push({ name: fullName, fn: value });
    } else if (typeof value === 'object') {
      out.push(...flattenGlobals(value as ScriptGlobalsMap<any>, fullName));
    } else {
      throw new Error(`Invalid script global "${fullName}"`);
    }
  }

  return out;
};

let buildHostBridgeSource = (
  capPrefix: string,
  fns: Array<{ name: string; arity: number }>
): string => {
  let lines: string[] = [];

  for (let { name, arity } of fns) {
    let params = Array.from({ length: arity }, (_, idx) => `a${idx}`).join(', ');
    lines.push(`export let ${name} = (${params}) => ${capPrefix}.${name}(${params});`);
  }

  return lines.join('\n') + '\n';
};

let compileModule = (
  moduleName: string,
  def: ScriptModuleDefinition<any>
): {
  source: InternalModuleSource;
  capabilities: CapabilityDefinition[];
  publicFunctions: string[];
} => {
  if (!isValidModuleName(moduleName)) {
    throw new Error(`Invalid script stdlib module name "${moduleName}"`);
  }

  let sourceKinds = [
    def.source !== undefined,
    def.files !== undefined,
    def.json !== undefined,
    def.text !== undefined
  ].filter(Boolean).length;

  if (sourceKinds > 1) {
    throw new Error(
      `Script module "${moduleName}" may specify at most one of source, files, json, or text`
    );
  }

  let publicFns = def.functions ?? {};
  let internalFns = def.internals ?? {};
  let publicFnNames = Object.keys(publicFns);
  let internalFnNames = Object.keys(internalFns);

  if (
    (def.json !== undefined || def.text !== undefined) &&
    (publicFnNames.length || internalFnNames.length)
  ) {
    throw new Error(
      `Data script module "${moduleName}" (json/text) cannot declare functions or internals`
    );
  }

  if (sourceKinds === 0 && internalFnNames.length > 0 && publicFnNames.length === 0) {
    throw new Error(
      `Script module "${moduleName}" declares internals without guest source or files`
    );
  }

  if (sourceKinds === 0 && publicFnNames.length === 0) {
    throw new Error(
      `Script module "${moduleName}" must provide source, files, json, text, or functions`
    );
  }

  if (def.json !== undefined) {
    return {
      source: {
        entry: '/data.json',
        files: [['/data.json', JSON.stringify(def.json)]]
      },
      capabilities: [],
      publicFunctions: []
    };
  }

  if (def.text !== undefined) {
    return {
      source: {
        entry: '/data.txt',
        files: [['/data.txt', def.text]]
      },
      capabilities: [],
      publicFunctions: []
    };
  }

  let allHostFns: Array<{ name: string; fn: ScriptFunctionDefinition<any> }> = [];
  let seenFnNames = new Set<string>();

  for (let [name, fn] of [...Object.entries(internalFns), ...Object.entries(publicFns)]) {
    if (!isValidBindingIdentifier(name)) {
      throw new Error(`Invalid function name "${name}" in script module "${moduleName}"`);
    }
    if (seenFnNames.has(name)) {
      throw new Error(
        `Duplicate function name "${name}" across functions and internals in script module "${moduleName}"`
      );
    }
    seenFnNames.add(name);
    allHostFns.push({ name, fn });
  }

  let capPrefix = `__m_${createHash('sha256').update(moduleName, 'utf8').digest('hex').slice(0, 12)}`;
  let capabilities = allHostFns.map(({ name, fn }) =>
    buildCapabilityDefinition(`${capPrefix}.${name}`, fn)
  );

  // Functions-only module: directly expose host functions from /main.ms.
  if (sourceKinds === 0) {
    let hostSource = buildHostBridgeSource(
      capPrefix,
      allHostFns.map(({ name, fn }) => ({ name, arity: fn.args.length }))
    );

    return {
      source: hostSource,
      capabilities,
      publicFunctions: publicFnNames
    };
  }

  // Pure guest module (no host functions or internals).
  if (allHostFns.length === 0) {
    if (def.source !== undefined) {
      return {
        source: def.source,
        capabilities: [],
        publicFunctions: []
      };
    }

    let files = def.files!;
    let entry = def.entry ?? (Object.hasOwn(files, '/main.ms') ? '/main.ms' : undefined);
    if (!entry || !Object.hasOwn(files, entry)) {
      throw new Error(
        `Script module "${moduleName}" with files must specify a valid entry path`
      );
    }

    let entries: BundleSource[] = Object.keys(files)
      .sort()
      .map(path => [path, files[path]!]);

    return {
      source: { entry, files: entries },
      capabilities: [],
      publicFunctions: []
    };
  }

  // Hybrid module: guest source/files + host bridge at /__host.ms.
  let userFiles: Record<string, string>;
  let userEntry: string;

  if (def.source !== undefined) {
    userEntry = '/main.ms';
    userFiles = { '/main.ms': def.source };
  } else {
    userFiles = { ...def.files! };
    let resolvedEntry =
      def.entry ?? (Object.hasOwn(userFiles, '/main.ms') ? '/main.ms' : undefined);
    if (!resolvedEntry || !Object.hasOwn(userFiles, resolvedEntry)) {
      throw new Error(
        `Script module "${moduleName}" with files must specify a valid entry path`
      );
    }
    userEntry = resolvedEntry;
  }

  if (Object.hasOwn(userFiles, '/__host.ms')) {
    throw new Error(
      `Script module "${moduleName}" cannot define "/__host.ms" when using functions or internals`
    );
  }

  let hostSource = buildHostBridgeSource(
    capPrefix,
    allHostFns.map(({ name, fn }) => ({ name, arity: fn.args.length }))
  );

  let mergedFiles: Record<string, string> = {
    ...userFiles,
    '/__host.ms': hostSource
  };

  let finalEntry = userEntry;
  if (publicFnNames.length > 0) {
    if (Object.hasOwn(mergedFiles, '/__entry.ms')) {
      throw new Error(
        `Script module "${moduleName}" cannot define "/__entry.ms" when combining functions with source/files`
      );
    }

    let relativeUserEntry = `.${userEntry}`;
    let entryLines = [`export * from ${JSON.stringify(relativeUserEntry)};`];
    if (hasDefaultExport(userFiles[userEntry]!)) {
      entryLines.push(`export { default } from ${JSON.stringify(relativeUserEntry)};`);
    }
    entryLines.push(`export { ${publicFnNames.join(', ')} } from './__host.ms';`);

    mergedFiles['/__entry.ms'] = entryLines.join('\n') + '\n';
    finalEntry = '/__entry.ms';
  }

  let entries: BundleSource[] = Object.keys(mergedFiles)
    .sort()
    .map(path => [path, mergedFiles[path]!]);

  return {
    source: { entry: finalEntry, files: entries },
    capabilities,
    publicFunctions: publicFnNames
  };
};

let resolveVersionInheritance = (
  runtimeId: string,
  versionKey: string,
  versions: Record<string, ScriptRuntimeVersionSpec<any, any, any>>,
  visiting = new Set<string>()
): {
  status: ScriptRuntimeVersionStatus;
  description?: string;
  globals: ScriptGlobalsMap<any>;
  modules: Record<string, ScriptModuleDefinition<any>>;
  limits?: Partial<Limits>;
  input?: ValidationType<any>;
  output?: ValidationType<any>;
} => {
  if (visiting.has(versionKey)) {
    throw new Error(
      `Cyclic runtime version inheritance detected in "${runtimeId}" involving "${versionKey}"`
    );
  }

  let spec = versions[versionKey];
  if (!spec) {
    throw new Error(`Runtime "${runtimeId}" extends unknown version "${versionKey}"`);
  }

  visiting.add(versionKey);

  let base =
    spec.extends !== undefined
      ? resolveVersionInheritance(runtimeId, spec.extends, versions, visiting)
      : {
          status: 'active' as ScriptRuntimeVersionStatus,
          globals: {} as ScriptGlobalsMap<any>,
          modules: {} as Record<string, ScriptModuleDefinition<any>>,
          limits: undefined as Partial<Limits> | undefined,
          input: undefined as ValidationType<any> | undefined,
          output: undefined as ValidationType<any> | undefined
        };

  visiting.delete(versionKey);

  let globals = spec.globals ? mergeGlobals(base.globals, spec.globals) : { ...base.globals };

  let modules: Record<string, ScriptModuleDefinition<any>> = { ...base.modules };
  if (spec.modules) {
    for (let [name, mod] of Object.entries(spec.modules)) {
      if (mod === null) delete modules[name];
      else modules[name] = mod;
    }
  }

  let limits =
    base.limits || spec.limits
      ? { ...(base.limits ?? {}), ...(spec.limits ?? {}) }
      : undefined;

  return {
    status: spec.status ?? 'active',
    description: spec.description,
    globals,
    modules,
    limits,
    input: spec.input !== undefined ? spec.input : base.input,
    output: spec.output !== undefined ? spec.output : base.output
  };
};

export let compileAndRegisterRuntime = (config: {
  id: string;
  description?: string;
  defaultVersion: string;
  versions: Record<string, ScriptRuntimeVersionSpec<any, any, any>>;
}): CompiledRuntime => {
  if (!config.id || typeof config.id !== 'string') {
    throw new Error('Script runtime id must be a non-empty string');
  }

  if (runtimeRegistry.has(config.id)) {
    throw new Error(`Script runtime "${config.id}" is already registered`);
  }

  let versionKeys = Object.keys(config.versions);
  if (!versionKeys.length) {
    throw new Error(`Script runtime "${config.id}" must declare at least one version`);
  }

  let defaultSpec = config.versions[config.defaultVersion];
  if (!defaultSpec) {
    throw new Error(
      `Script runtime "${config.id}" defaultVersion "${config.defaultVersion}" is not declared`
    );
  }
  if ((defaultSpec.status ?? 'active') !== 'active') {
    throw new Error(
      `Script runtime "${config.id}" defaultVersion "${config.defaultVersion}" must have status "active"`
    );
  }

  let compiledVersions = new Map<string, CompiledRuntimeVersion>();
  let versionDescriptions: Record<string, ScriptRuntimeVersionDescription> = {};

  for (let versionKey of versionKeys) {
    let resolved = resolveVersionInheritance(config.id, versionKey, config.versions);

    let capabilities: CapabilityDefinition[] = [];
    let capabilityNames: string[] = [];
    let capabilityArityMap = new Map<string, number | undefined>();
    let internalModuleSources: Record<string, InternalModuleSource> = {};
    let internalModuleNames: string[] = [];
    let globalDescriptions: ScriptRuntimeVersionDescription['globals'] = [];
    let moduleDescriptions: ScriptRuntimeVersionDescription['modules'] = [];

    if (resolved.status !== 'sunset') {
      let flatGlobals = flattenGlobals(resolved.globals);
      for (let { name, fn } of flatGlobals) {
        let capDef = buildCapabilityDefinition(name, fn);
        capabilities.push(capDef);
        capabilityNames.push(name);
        capabilityArityMap.set(name, fn.args.length);
        globalDescriptions.push({
          name,
          ...(fn.description !== undefined ? { description: fn.description } : {}),
          arity: fn.args.length,
          ordinaryErrors: Object.keys(fn.ordinaryErrors ?? {})
        });
      }

      for (let [modName, modDef] of Object.entries(resolved.modules)) {
        let compiledMod = compileModule(modName, modDef);
        internalModuleSources[modName] = compiledMod.source;
        internalModuleNames.push(modName);

        for (let capDef of compiledMod.capabilities) {
          capabilities.push(capDef);
          capabilityNames.push(capDef.name);
          capabilityArityMap.set(capDef.name, capDef.args.length);
        }

        moduleDescriptions.push({
          name: modName,
          ...(modDef.description !== undefined ? { description: modDef.description } : {}),
          functions: compiledMod.publicFunctions,
          ...(modDef.types !== undefined ? { types: modDef.types } : {})
        });
      }

      // Fail fast at runtime definition time if any declared stdlib module is malformed.
      if (internalModuleNames.length > 0) {
        let probeLines = internalModuleNames.map(
          (name, idx) => `import * as _m${idx} from ${JSON.stringify(name)};`
        );
        probeLines.push('return null;');
        let probeBytes = encodeBundle(
          '/__probe.ms',
          [['/__probe.ms', probeLines.join('\n')]],
          resolved.limits
        );
        let probeResult = validateBundle(probeBytes, {
          limits: resolved.limits,
          capabilities: capabilityArityMap,
          internalModules: internalModuleSources
        });
        if (!probeResult.ok) {
          throw new Error(
            `Invalid stdlib module in script runtime "${config.id}@${versionKey}": ${probeResult.diagnostic.message}` +
              (probeResult.diagnostic.file ? ` (${probeResult.diagnostic.file})` : '')
          );
        }
      }
    }

    let profileCacheKey = `${config.id}@${versionKey}`;
    let versionDesc: ScriptRuntimeVersionDescription = {
      version: versionKey,
      status: resolved.status,
      ...(resolved.description !== undefined ? { description: resolved.description } : {}),
      globals: globalDescriptions,
      modules: moduleDescriptions,
      ...(resolved.limits !== undefined ? { limits: resolved.limits } : {})
    };
    versionDescriptions[versionKey] = versionDesc;

    compiledVersions.set(versionKey, {
      runtimeId: config.id,
      version: versionKey,
      status: resolved.status,
      description: resolved.description,
      capabilities,
      capabilityNames,
      capabilityArityMap,
      internalModuleSources,
      internalModuleNames,
      limits: resolved.limits,
      inputValidator: resolved.input,
      outputValidator: resolved.output,
      describe: versionDesc,
      getProfile: () => {
        let existing = cachedProfiles.get(profileCacheKey);
        if (existing) return existing;

        let profile = getScriptingEngine().createProfile({
          capabilities,
          internalModules: internalModuleSources,
          limits: resolved.limits
        });
        cachedProfiles.set(profileCacheKey, profile);
        return profile;
      },
      bindContext: (executionId: string, context: unknown) => {
        if (activeContexts.has(executionId)) {
          throw new ServiceError(
            badRequestError({
              message: `Concurrent script execution with duplicate executionId "${executionId}"`
            })
          );
        }

        activeContexts.set(executionId, context);
        return () => {
          activeContexts.delete(executionId);
        };
      }
    });
  }

  let compiled: CompiledRuntime = {
    id: config.id,
    description: config.description,
    defaultVersion: config.defaultVersion,
    versions: compiledVersions,
    describe: {
      id: config.id,
      ...(config.description !== undefined ? { description: config.description } : {}),
      defaultVersion: config.defaultVersion,
      versions: versionDescriptions
    }
  };

  runtimeRegistry.set(config.id, compiled);
  return compiled;
};

export let getCompiledRuntime = (runtimeId: string) => runtimeRegistry.get(runtimeId);

export let getCompiledRuntimeVersion = (runtimeId: string, version: string) =>
  runtimeRegistry.get(runtimeId)?.versions.get(version);

export let unregisterScriptRuntime = (runtimeId: string) => {
  let existing = runtimeRegistry.get(runtimeId);
  if (!existing) return false;

  for (let versionKey of existing.versions.keys()) {
    let key = `${runtimeId}@${versionKey}`;
    let profile = cachedProfiles.get(key);
    if (profile) {
      profile.close();
      cachedProfiles.delete(key);
    }
  }

  return runtimeRegistry.delete(runtimeId);
};
