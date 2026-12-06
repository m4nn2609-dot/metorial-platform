export { defaultLimits, type Limits } from './common/limits';

export type {
  Diagnostic,
  DiagnosticFrame,
  DiagnosticPhase,
  ErrorCode,
  ModuleDiagnosticReason
} from './common/diagnostics';

export type { Span } from './common/types';

export type { Program } from './language/ast';

export type { ParseStats } from './language/parse-budget';

export {
  isCapabilityName,
  parse,
  serializeProgram,
  validate,
  validateBundle
} from './language/api';
