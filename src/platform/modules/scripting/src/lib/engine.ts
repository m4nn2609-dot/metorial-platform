import { badRequestError, internalServerError, ServiceError } from '@lowerdeck/error';
import {
  createScripting,
  type CapabilityDefinition,
  type Scripting,
  type ScriptingOptions
} from '@metorial/secure-scripting';
import { scriptingSettings } from '../env';

let registeredCapabilities = new Map<string, CapabilityDefinition>();
let engineOverrides: Partial<ScriptingOptions> = {};
let activeEngine: Scripting | undefined;
let closeListeners = new Set<() => void>();

export let onScriptingEngineClose = (listener: () => void) => {
  closeListeners.add(listener);
  return () => {
    closeListeners.delete(listener);
  };
};

let buildIsolation = (): ScriptingOptions['isolation'] => {
  if (engineOverrides.isolation) return engineOverrides.isolation;

  let mode = scriptingSettings.isolationMode ?? 'development';
  if (mode === 'docker') {
    let image = scriptingSettings.dockerImage;
    if (!image) {
      throw new ServiceError(
        internalServerError({
          message: 'SCRIPTING_DOCKER_IMAGE must be set when SCRIPTING_ISOLATION_MODE is docker'
        })
      );
    }

    return { mode: 'docker', image };
  }

  return { mode: 'development' };
};

let getAllCapabilities = () => [
  ...registeredCapabilities.values(),
  ...(engineOverrides.capabilities ?? [])
];

export let getRegisteredCapabilityMap = (
  names?: readonly string[]
): ReadonlyMap<string, number | undefined> => {
  let all = new Map<string, CapabilityDefinition>();
  for (let cap of getAllCapabilities()) all.set(cap.name, cap);

  let map = new Map<string, number | undefined>();
  if (!names) {
    for (let [name, cap] of all) map.set(name, cap.args.length);
    return map;
  }

  for (let name of names) {
    let cap = all.get(name);
    if (cap) map.set(name, cap.args.length);
  }

  return map;
};

export let registerScriptCapability = (definition: CapabilityDefinition) => {
  if (activeEngine) {
    throw new ServiceError(
      badRequestError({
        message: 'Cannot register script capabilities after the scripting engine has started'
      })
    );
  }

  if (registeredCapabilities.has(definition.name)) {
    throw new ServiceError(
      badRequestError({
        message: `Script capability "${definition.name}" is already registered`
      })
    );
  }

  registeredCapabilities.set(definition.name, definition);
};

export let configureScriptingEngine = (options: Partial<ScriptingOptions>) => {
  if (activeEngine) {
    throw new ServiceError(
      badRequestError({
        message: 'Cannot configure scripting engine after it has started'
      })
    );
  }

  engineOverrides = { ...engineOverrides, ...options };
};

export let getScriptingEngine = (): Scripting => {
  if (activeEngine) return activeEngine;

  activeEngine = createScripting({
    ...engineOverrides,
    isolation: buildIsolation(),
    workers: engineOverrides.workers ?? scriptingSettings.workers,
    maxActivePerWorker:
      engineOverrides.maxActivePerWorker ?? scriptingSettings.maxActivePerWorker,
    maxQueued: engineOverrides.maxQueued ?? scriptingSettings.maxQueued,
    tenantAffinity: engineOverrides.tenantAffinity ?? scriptingSettings.tenantAffinity,
    capabilities: getAllCapabilities()
  });

  return activeEngine;
};

export let closeScriptingEngine = async () => {
  let engine = activeEngine;
  activeEngine = undefined;

  for (let listener of closeListeners) {
    listener();
  }

  if (engine) await engine.close();
};
