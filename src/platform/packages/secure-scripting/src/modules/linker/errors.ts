import type { DiagnosticPhase } from '../../common/diagnostics';
import { faultInPhase, ScriptFault } from '../../common/faults';
import type { Span } from '../../common/types';

export let linkError = (message: string, span?: Span): never => {
  throw new ScriptFault('module_link', message, span);
};

export let inPhase = <T>(phase: DiagnosticPhase, execute: () => T): T => {
  try {
    return execute();
  } catch (error) {
    throw faultInPhase(error, phase);
  }
};

export let atFile = <T>(file: string, execute: () => T, span?: Span): T => {
  try {
    return execute();
  } catch (error) {
    if (error instanceof ScriptFault && error.file === undefined) {
      let fault = new ScriptFault(
        error.code,
        error.message,
        error.span ?? span,
        file,
        error.phase
      );
      if (error.trace !== undefined) fault.trace = error.trace;
      if (error.traceTruncated === true) fault.traceTruncated = true;
      if (error.reason !== undefined) fault.reason = error.reason;
      throw fault;
    }
    throw error;
  }
};
