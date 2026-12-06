import type { Span } from './types';

export let maxDiagnosticFrames = 8;

export let unsupportedVarMessage =
  "Declarations using 'var' are unsupported. Use 'let' for reassignable bindings or 'const' for non-reassignable bindings.";

let diagnosticMessageUnits = 256;
let unsafeDiagnosticChars =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ud800-\udfff]/gu;

export let errorCodes = Object.freeze({
  syntax: true,
  UNSUPPORTED_VAR_DECLARATION: true,
  representation: true,
  semantic: true,
  module_link: true,
  undefined_binding: true,
  invalid_operation: true,
  type: true,
  permission: true,
  fuel: true,
  memory: true,
  depth: true,
  external_limit: true,
  external_response: true,
  external_failure: true,
  guest_throw: true,
  module_reference: true,
  json_syntax: true,
  regex_syntax: true,
  integrity: true,
  output_limit: true,
  input_limit: true,
  deadline: true,
  cancelled: true,
  isolation: true,
  internal: true,
  admission: true
});

export type ErrorCode = keyof typeof errorCodes;

export let isOrdinaryFaultCode = (code: unknown): boolean =>
  code === 'type' ||
  code === 'invalid_operation' ||
  code === 'module_reference' ||
  code === 'json_syntax' ||
  code === 'regex_syntax';

export let diagnosticPhases = Object.freeze({
  api: true,
  admission: true,
  lex: true,
  parse: true,
  validation: true,
  link: true,
  preparation: true,
  input: true,
  runtime: true,
  capability: true,
  output: true,
  worker: true
});

export type DiagnosticPhase = keyof typeof diagnosticPhases;

export type DiagnosticFrame = { kind: 'call' | 'import'; span: Span; file?: string };

export let moduleDiagnostics = Object.freeze({
  unavailable_internal: 'Internal module is not available in this execution',
  missing_target: 'Virtual module target was not found in the bundle',
  forbidden_target: 'Forbidden virtual module specifier or path',
  ambiguous_target: 'Ambiguous module target; select an explicit filename',
  cyclic_dependency: 'Cyclic virtual module dependency'
});

export type ModuleDiagnosticReason = keyof typeof moduleDiagnostics;

export type Diagnostic = {
  code: ErrorCode;
  message: string;
  span?: Span;
  file?: string;
  phase?: DiagnosticPhase;
  catchable?: boolean;
  trace?: DiagnosticFrame[];
  traceTruncated?: true;
  reason?: ModuleDiagnosticReason;
};

export type DiagnosticTrace = { trace?: DiagnosticFrame[]; traceTruncated?: true };

export let diagnosticMessage = (message: string): string => {
  let truncated = message.length > diagnosticMessageUnits;
  let bounded = truncated ? message.slice(0, diagnosticMessageUnits - 3) : message;
  return bounded.replace(unsafeDiagnosticChars, '?') + (truncated ? '...' : '');
};

export let appendDiagnosticFrame = (
  fault: DiagnosticTrace,
  kind: DiagnosticFrame['kind'],
  span: Span,
  file?: string
): void => {
  if ((fault.trace?.length ?? 0) >= maxDiagnosticFrames) {
    fault.traceTruncated = true;
    return;
  }
  fault.trace ??= [];
  fault.trace.push({ kind, span, ...(file === undefined ? {} : { file }) });
};
