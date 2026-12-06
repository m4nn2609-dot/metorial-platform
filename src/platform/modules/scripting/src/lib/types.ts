import type { ScriptSnippet } from '@metorial/db';
import type {
  Diagnostic,
  DiagnosticFrame,
  DiagnosticPhase,
  ErrorCode,
  ExecutionMetrics,
  ModuleDiagnosticReason,
  Span,
  WireValue
} from '@metorial/secure-scripting';

export type ScriptSource = {
  entry: string;
  files: Record<string, string>;
};

export type ScriptExecutionError = {
  code: ErrorCode;
  message: string;
  phase?: DiagnosticPhase;
  reason?: ModuleDiagnosticReason;
  file?: string;
  span?: Span;
  trace?: DiagnosticFrame[];
  traceTruncated?: true;
  catchable?: boolean;
};

export type ScriptSnippetMutationResult =
  | {
      status: 'success';
      snippet: ScriptSnippet;
    }
  | {
      status: 'error';
      error: ScriptExecutionError;
    };

export type ScriptRunResult =
  | {
      status: 'success';
      value: WireValue | undefined;
      runtimeVersion: string;
      metrics: ExecutionMetrics;
    }
  | {
      status: 'error';
      error: ScriptExecutionError;
      runtimeVersion: string;
      metrics: ExecutionMetrics;
    };

export type BufferedUsageCounters = {
  executionCount: number;
  successCount: number;
  errorCount: number;
  astCacheHitCount: number;
  astCacheMissCount: number;
  wallMsSum: number;
  wallMsMax: number;
  activeMsSum: number;
  fuelConsumedSum: number;
  externalCallsSum: number;
  peakBytesMax: number;
};

export type BufferedErrorSample = PrismaJson.ScriptErrorDiagnosticSample;

export type BufferedErrorEntry = {
  snippetOid: bigint;
  hash: string;
  count: number;
  sample: BufferedErrorSample;
};

export let toScriptExecutionError = (diagnostic: Diagnostic): ScriptExecutionError => ({
  code: diagnostic.code,
  message: diagnostic.message,
  ...(diagnostic.phase !== undefined ? { phase: diagnostic.phase } : {}),
  ...(diagnostic.reason !== undefined ? { reason: diagnostic.reason } : {}),
  ...(diagnostic.file !== undefined ? { file: diagnostic.file } : {}),
  ...(diagnostic.span !== undefined ? { span: diagnostic.span } : {}),
  ...(diagnostic.trace !== undefined ? { trace: diagnostic.trace } : {}),
  ...(diagnostic.traceTruncated === true ? { traceTruncated: true as const } : {}),
  ...(diagnostic.catchable !== undefined ? { catchable: diagnostic.catchable } : {})
});

let serviceFaultCodes = new Set<ErrorCode>(['internal', 'isolation', 'integrity']);

export let isServiceFaultCode = (code: ErrorCode) => serviceFaultCodes.has(code);
