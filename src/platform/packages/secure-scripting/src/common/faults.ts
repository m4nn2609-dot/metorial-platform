import {
  type Diagnostic,
  type DiagnosticFrame,
  diagnosticMessage,
  type DiagnosticPhase,
  type ErrorCode,
  type ModuleDiagnosticReason,
  moduleDiagnostics
} from './diagnostics';
import type { Span } from './types';

export class ScriptFault extends Error {
  trace?: DiagnosticFrame[];
  traceTruncated?: true;
  reason?: ModuleDiagnosticReason;

  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly span?: Span,
    readonly file?: string,
    public phase?: DiagnosticPhase
  ) {
    super(message);
  }

  toDiagnostic(phase = this.phase, catchable = false): Diagnostic {
    return {
      code: this.code,
      message: diagnosticMessage(this.message),
      ...(phase === undefined ? {} : { phase }),
      catchable,
      ...(this.reason === undefined ? {} : { reason: this.reason }),
      ...(this.trace === undefined ? {} : { trace: this.trace }),
      ...(this.traceTruncated === true ? { traceTruncated: true } : {}),
      ...(this.span === undefined ? {} : { span: this.span }),
      ...(this.file === undefined ? {} : { file: this.file })
    };
  }
}

export let moduleFault = (reason: ModuleDiagnosticReason, span?: Span): ScriptFault => {
  let fault = new ScriptFault('module_link', moduleDiagnostics[reason], span);
  fault.reason = reason;
  return fault;
};

export let faultInPhase = (error: unknown, phase: DiagnosticPhase): unknown => {
  if (error instanceof ScriptFault) error.phase ??= phase;
  return error;
};

export let diagnosticFor = (error: unknown, phase: DiagnosticPhase): Diagnostic => {
  if (error instanceof ScriptFault) return error.toDiagnostic(error.phase ?? phase);

  return {
    phase,
    catchable: false,
    code: 'internal',
    message: 'Unexpected scripting failure'
  };
};
