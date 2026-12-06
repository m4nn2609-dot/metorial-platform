export { defaultLimits, parse, serializeProgram, validate, validateBundle } from './language';

export type {
  Diagnostic,
  DiagnosticPhase,
  DiagnosticFrame,
  ModuleDiagnosticReason,
  ErrorCode,
  Limits,
  Program,
  Span
} from './language';

export type { ExecutionMetrics, ExecutionResult } from './engine/types';

export type {
  CapabilityAudit,
  CapabilityContext,
  CapabilityDefinition,
  ExecutionIdentity
} from './capabilities/types';

export { capabilityFailure, type CapabilityFailure } from './capabilities/failures';

export type { Schema } from './capabilities/schema';

export type { SupervisorOptions } from './isolation/supervisor/types';

export type { InternalModuleSource } from './modules/snapshot/format';

export type { BundleSource } from './modules/bundle/files';

export type { WireValue } from './wire/options';

export {
  createScripting,
  type RunRequest,
  type Scripting,
  type ScriptingOptions,
  type ScriptingProfile,
  type ScriptingProfileOptions
} from './host/scripting';

export { decodeData, encodeBundle, encodeData } from './host/data';
