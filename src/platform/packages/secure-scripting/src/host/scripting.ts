import { types } from 'node:util';
import { insideCapability } from '../capabilities/dispatch';
import { CapabilityGateway } from '../capabilities/gateway';
import type { ExecutionIdentity, GatewayOptions } from '../capabilities/types';
import type { DiagnosticPhase } from '../common/diagnostics';
import { diagnosticFor, ScriptFault } from '../common/faults';
import { type Limits, resolveLimits } from '../common/limits';
import { utf8Size } from '../common/utf8';
import type { ExecutionResult } from '../engine/types';
import { createProcessSupervisor } from '../isolation/supervisor/supervisor';
import type { SupervisorOptions } from '../isolation/supervisor/types';
import { bundleByteLimit } from '../modules/bundle/files';
import {
  type InternalModuleSource,
  isModuleSnapshot,
  sourceBundle
} from '../modules/snapshot/format';
import { InternalModules } from '../modules/snapshot/registry';
import { checkBytes, copyIdentity } from './admission';

let encoder = new TextEncoder();
let nullInput = encoder.encode('null');

export type ScriptingOptions = SupervisorOptions &
  GatewayOptions & { limits?: Partial<Limits> };

export type ScriptingProfileOptions = GatewayOptions & {
  limits?: Partial<Limits>;
  internalModules?: Readonly<Record<string, InternalModuleSource>>;
};

export type RunRequest = {
  identity: ExecutionIdentity;
  program:
    { source: string | Uint8Array } | { representation: Uint8Array } | { bundle: Uint8Array };
  input?: Uint8Array;
  capabilities?: readonly string[];
  internalModules?: readonly string[];
  limits?: Partial<Limits>;
  signal?: AbortSignal;
};

export type ScriptingProfile = {
  execute: (request: RunRequest) => Promise<ExecutionResult>;
  close: () => void;
  registerInternalModule: (name: string, source: InternalModuleSource) => void;
  replaceInternalModule: (name: string, source: InternalModuleSource) => void;
  removeInternalModule: (name: string) => boolean;
};

export type Scripting = {
  execute: (request: RunRequest) => Promise<ExecutionResult>;
  close: () => Promise<void>;
  registerInternalModule: (name: string, source: InternalModuleSource) => void;
  replaceInternalModule: (name: string, source: InternalModuleSource) => void;
  removeInternalModule: (name: string) => boolean;
  createProfile: (options?: ScriptingProfileOptions) => ScriptingProfile;
};

export let createScripting = (options: ScriptingOptions): Scripting => {
  let maxima = resolveLimits(options.limits);
  let supervisor = createProcessSupervisor(options);
  let profiles = new Set<InternalModules>();

  let createBoundRunner = (
    gateway: CapabilityGateway,
    registry: InternalModules,
    boundMaxima: Limits
  ) => {
    return async (request: RunRequest): Promise<ExecutionResult> => {
      let started = performance.now();

      let phase: DiagnosticPhase = 'api';

      try {
        if (insideCapability())
          throw new ScriptFault('permission', 'Re-entrant scripting is forbidden');

        if (typeof request !== 'object' || request === null || types.isProxy(request))
          throw new ScriptFault('admission', 'Invalid scripting request transport');
        let programProperty = Object.getOwnPropertyDescriptor(request, 'program');
        if (programProperty === undefined || !Object.hasOwn(programProperty, 'value'))
          throw new ScriptFault('admission', 'Invalid scripting program transport');
        let executable: RunRequest['program'] = programProperty.value;

        let { signal } = request;
        let limits: Limits;
        try {
          limits = resolveLimits(request.limits, boundMaxima);
        } catch {
          throw new ScriptFault(
            'admission',
            'Execution limits must be known safe integers within host policy'
          );
        }
        let deadline = started + limits.wallTimeMs;
        let checkpoint = () => {
          if (signal?.aborted) throw new ScriptFault('cancelled', 'Execution cancelled');
          if (performance.now() >= deadline)
            throw new ScriptFault('deadline', 'Execution deadline exceeded');
        };
        checkpoint();

        let identity = copyIdentity(request.identity);
        phase = 'capability';
        let grant = gateway.bind(request.capabilities ?? [], identity, limits, deadline);
        phase = 'admission';
        let format: 'source' | 'ast' | 'bundle';
        let program: Uint8Array;

        if (typeof executable !== 'object' || executable === null || types.isProxy(executable))
          throw new ScriptFault('admission', 'Invalid scripting program transport');
        let bundleProperty = Object.getOwnPropertyDescriptor(executable, 'bundle');
        if (bundleProperty !== undefined) {
          if (
            !Object.hasOwn(bundleProperty, 'value') ||
            'source' in executable ||
            'representation' in executable
          )
            throw new ScriptFault('admission', 'Invalid virtual bundle transport');
          format = 'bundle';
          program = checkBytes(bundleProperty.value, bundleByteLimit(limits), 'admission');
          if (isModuleSnapshot(program))
            throw new ScriptFault('admission', 'Invalid virtual bundle transport');
        } else if ('bundle' in executable) {
          throw new ScriptFault('admission', 'Invalid virtual bundle transport');
        } else if ('source' in executable) {
          format = 'source';
          let source = executable.source;

          if (typeof source === 'string') {
            if (source.length > limits.sourceBytes)
              throw new ScriptFault('syntax', 'Source byte limit exceeded');

            let bytes = utf8Size(source);
            if (bytes < 0 || bytes > limits.sourceBytes)
              throw new ScriptFault('syntax', 'Invalid or oversized source');

            program = encoder.encode(source);
          } else {
            program = checkBytes(source, limits.sourceBytes, 'syntax');
          }
        } else if ('representation' in executable) {
          format = 'ast';
          program = checkBytes(
            executable.representation,
            limits.representationBytes,
            'representation'
          );
        } else throw new ScriptFault('admission', 'Invalid scripting program transport');

        let grants = Object.getOwnPropertyDescriptor(request, 'internalModules');
        if (grants !== undefined) {
          if (
            !Object.hasOwn(grants, 'value') ||
            (format === 'ast' && grants.value !== undefined)
          )
            throw new ScriptFault(
              'admission',
              'Internal module grants require source or a source bundle'
            );
          if (grants.value !== undefined) {
            checkpoint();
            if (format === 'source') program = sourceBundle(program, limits);
            program = registry.snapshot(program, grants.value, limits, checkpoint);
            format = 'bundle';
          }
        }

        phase = 'input';
        let input =
          request.input === undefined
            ? nullInput
            : checkBytes(request.input, limits.inputBytes, 'input_limit');
        checkpoint();

        let remaining = Math.floor(deadline - performance.now());
        if (remaining < 1) throw new ScriptFault('deadline', 'Execution deadline exceeded');

        phase = 'worker';
        let result = await supervisor.execute(
          {
            program,
            input,
            format,
            limits: { ...limits, wallTimeMs: remaining },
            capabilities: grant.capabilities,
            tenantId: identity.tenantId
          },
          grant.invoke,
          signal
        );

        if (result.ok) checkpoint();

        return {
          ...result,
          metrics: { ...result.metrics, wallMs: performance.now() - started }
        };
      } catch (error) {
        return {
          ok: false,
          diagnostic: diagnosticFor(error, phase),
          metrics: { wallMs: performance.now() - started }
        };
      }
    };
  };

  let gateway = new CapabilityGateway({
    ...options,
    maxPending: options.maxPending ?? Math.max(16, supervisor.capacity)
  });
  let registry = new InternalModules(maxima);
  let execute = createBoundRunner(gateway, registry, maxima);

  let createProfile = (profileOptions: ScriptingProfileOptions = {}): ScriptingProfile => {
    let profileMaxima = resolveLimits(profileOptions.limits, maxima);
    let profileGateway = new CapabilityGateway({
      ...profileOptions,
      maxPending: profileOptions.maxPending ?? Math.max(16, supervisor.capacity)
    });
    let profileRegistry = new InternalModules(profileMaxima);

    if (profileOptions.internalModules) {
      for (let [name, source] of Object.entries(profileOptions.internalModules)) {
        profileRegistry.register(name, source, false);
      }
    }

    profiles.add(profileRegistry);

    return {
      execute: createBoundRunner(profileGateway, profileRegistry, profileMaxima),
      close: () => {
        profileRegistry.clear();
        profiles.delete(profileRegistry);
      },
      registerInternalModule: (name, source) => profileRegistry.register(name, source, false),
      replaceInternalModule: (name, source) => profileRegistry.register(name, source, true),
      removeInternalModule: name => profileRegistry.remove(name)
    };
  };

  return {
    execute,
    close: () => {
      registry.clear();
      for (let profileRegistry of profiles) profileRegistry.clear();
      profiles.clear();
      return supervisor.close();
    },
    registerInternalModule: (name, source) => registry.register(name, source, false),
    replaceInternalModule: (name, source) => registry.register(name, source, true),
    removeInternalModule: name => registry.remove(name),
    createProfile
  };
};
