import {
  type Diagnostic,
  type DiagnosticFrame,
  type DiagnosticPhase,
  diagnosticPhases,
  type ErrorCode,
  errorCodes,
  isOrdinaryFaultCode,
  maxDiagnosticFrames,
  type ModuleDiagnosticReason,
  moduleDiagnostics,
  unsupportedVarMessage
} from '../../common/diagnostics';
import { ScriptFault } from '../../common/faults';
import type { Span } from '../../common/types';
import type { ExecutionResult } from '../../engine/types';
import { snapshotFileSize } from '../../modules/snapshot/format';
import { valueWireOptions } from '../../wire/options';
import { decodeWire } from '../../wire/reader';
import { exactFields, integer, readControl, record } from '../protocol/control';
import { type Frame, maxControlBytes, ProtocolError, unpack } from '../protocol/frames';
import type { Job } from './types';

let metricFields = [
  'fuelConsumed',
  'closures',
  'boundMethods',
  'guestCalls',
  'regexCompiles',
  'regexSearches',
  'regexScannedBytes',
  'regexMatches',
  'peakBytes',
  'allocatedBytes',
  'externalCalls',
  'activeMs',
  'wallMs',
  'externalBytes',
  'parserWork',
  'parserBytes',
  'parserTokens',
  'astNodes',
  'bundleFiles',
  'internalModules',
  'bundleBytes',
  'modulesLinked',
  'moduleEdges',
  'moduleWork',
  'moduleValidationWork',
  'modulePreparationBytes',
  'preparationMs',
  'bundleAdmissionMs',
  'parseMs',
  'linkMs',
  'evaluationMs',
  'modulesInitialized',
  'modulesFailed',
  'moduleCacheHits',
  'codeFiles',
  'codeBytes',
  'jsonFiles',
  'jsonBytes',
  'textFiles',
  'textBytes',
  'dataModulesPrepared',
  'dataPreparationBytes',
  'jsonPreparationWork',
  'jsonItems',
  'resolutionAttempts'
];
export let externalErrorCodes = new Set<ErrorCode>([
  'permission',
  'external_limit',
  'external_failure',
  'external_response',
  'type',
  'cancelled',
  'deadline'
]);
let isolatedDiagnostics: Record<ErrorCode, string> = {
  UNSUPPORTED_VAR_DECLARATION: unsupportedVarMessage,
  syntax: 'Invalid source syntax or source limit exceeded',
  representation: 'Invalid program representation',
  semantic: 'Invalid program semantics',
  module_link: 'Invalid virtual module dependency or export',
  module_reference: 'Module export is unavailable',
  undefined_binding: 'Undefined binding',
  invalid_operation: 'Invalid operation',
  type: 'Invalid operand or argument type',
  permission: 'Capability denied',
  fuel: 'Execution fuel limit exceeded',
  memory: 'Accounted memory limit exceeded',
  depth: 'Depth limit exceeded',
  external_limit: 'External operation limit exceeded',
  external_response: 'Invalid external response',
  external_failure: 'External operation failed',
  guest_throw: 'Uncaught guest exception',
  json_syntax: 'Invalid JSON',
  regex_syntax: 'Invalid regular expression',
  integrity: 'Scripting integrity check failed',
  output_limit: 'Output limit exceeded',
  input_limit: 'Invalid input or input limit exceeded',
  deadline: 'Execution deadline elapsed',
  cancelled: 'Execution cancelled',
  isolation: 'Isolated worker unavailable',
  internal: 'Unexpected scripting failure',
  admission: 'Scripting admission limit exceeded'
};

export let failure = (code: ErrorCode, message: string, wallMs = 0): ExecutionResult => ({
  ok: false,
  diagnostic: {
    code,
    message,
    catchable: false,
    phase: code === 'admission' ? 'admission' : code === 'input_limit' ? 'input' : 'worker'
  },
  metrics: { wallMs }
});

export let decodeResult = (
  frame: Frame,
  job: Job,
  sanitize: boolean
): ExecutionResult & { retire?: true; memory?: number } => {
  let [metadataBytes, output] = unpack(
    frame.body,
    maxControlBytes,
    job.request.limits.outputBytes
  );
  if (!metadataBytes || !output || frame.call || job.awaiting) throw new ProtocolError();
  let metadata = record(readControl(metadataBytes));
  let memory =
    metadata.memory === undefined
      ? {}
      : { memory: integer(metadata.memory, 0, Number.MAX_SAFE_INTEGER) };
  let rawMetrics = record(metadata.metrics);
  exactFields(rawMetrics, [], metricFields);
  let metrics: ExecutionResult['metrics'] = {};
  for (let [field, value] of Object.entries(rawMetrics)) {
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      value < 0 ||
      value > Number.MAX_SAFE_INTEGER
    ) {
      throw new ProtocolError();
    }
    Object.defineProperty(metrics, field, {
      value,
      enumerable: true,
      configurable: true,
      writable: true
    });
  }
  if (metadata.ok === true) {
    exactFields(metadata, ['ok', 'metrics'], ['resultKind', 'memory']);
    if (metadata.resultKind !== undefined) {
      if (metadata.resultKind !== 'undefined' || output.length !== 0)
        throw new ProtocolError();
      return { ok: true, metrics, resultKind: 'undefined', ...memory };
    }
    let { limits } = job.request;
    if (!job.cancelled) {
      try {
        decodeWire(output, {
          ...valueWireOptions(limits, limits.outputBytes, 'isolation'),
          checkpoint: () => {
            if (performance.now() >= job.deadline)
              throw new ScriptFault('deadline', 'Execution deadline elapsed');
          }
        });
      } catch (error) {
        if (error instanceof ScriptFault && error.code === 'deadline')
          return failure(error.code, error.message);
        throw error;
      }
    }
    return { ok: true, metrics, output, ...memory };
  }

  exactFields(metadata, ['ok', 'metrics', 'diagnostic'], ['retire', 'memory']);
  if (metadata.retire !== undefined && metadata.retire !== true) throw new ProtocolError();
  if (metadata.ok !== false || output.length) throw new ProtocolError();
  let raw = record(metadata.diagnostic);
  exactFields(
    raw,
    ['code', 'message'],
    ['span', 'file', 'phase', 'catchable', 'trace', 'traceTruncated', 'reason']
  );
  if (
    (raw.phase !== undefined &&
      (typeof raw.phase !== 'string' || !Object.hasOwn(diagnosticPhases, raw.phase))) ||
    (raw.catchable !== undefined && typeof raw.catchable !== 'boolean') ||
    (raw.catchable === true &&
      ((raw.phase !== 'runtime' && raw.phase !== 'capability') ||
        (raw.code !== 'guest_throw' && !isOrdinaryFaultCode(raw.code)))) ||
    (raw.reason !== undefined &&
      (raw.code !== 'module_link' ||
        typeof raw.reason !== 'string' ||
        !Object.hasOwn(moduleDiagnostics, raw.reason))) ||
    typeof raw.code !== 'string' ||
    !Object.hasOwn(errorCodes, raw.code) ||
    typeof raw.message !== 'string' ||
    raw.message.length > 512 ||
    /[\u0000-\u001f\u007f]/.test(raw.message)
  ) {
    throw new ProtocolError();
  }
  let code = raw.code as ErrorCode;
  let reason = raw.reason as ModuleDiagnosticReason | undefined;
  let diagnostic: Diagnostic = {
    code,
    message: sanitize
      ? reason === undefined
        ? isolatedDiagnostics[code]
        : moduleDiagnostics[reason]
      : raw.message,
    ...(reason === undefined ? {} : { reason }),
    phase: (raw.phase as DiagnosticPhase | undefined) ?? 'worker',
    catchable: raw.catchable ?? false
  };
  let location = (file: unknown, span: unknown): { file?: string; span?: Span } => {
    let details: { file?: string; span?: Span } = {};
    let fileSize: number | undefined;
    if (file !== undefined) {
      if (job.request.format !== 'bundle' || typeof file !== 'string')
        throw new ProtocolError();

      fileSize = snapshotFileSize(job.request.program, file, job.request.limits, () => {
        if (performance.now() >= job.deadline)
          throw new ScriptFault('deadline', 'Execution deadline elapsed');
      });
      if (fileSize === undefined) throw new ProtocolError();
      details.file = file;
    }
    if (span !== undefined) {
      let bounds = record(span);
      exactFields(bounds, ['start', 'end']);
      let bound =
        fileSize ??
        (job.request.format === 'source'
          ? job.request.program.byteLength
          : job.request.limits.sourceBytes);
      let start = integer(bounds.start, 0, bound);
      details.span = { start, end: integer(bounds.end, start, bound) };
    }
    return details;
  };

  try {
    Object.assign(diagnostic, location(raw.file, raw.span));
    if (raw.trace !== undefined) {
      if (
        !Array.isArray(raw.trace) ||
        raw.trace.length === 0 ||
        raw.trace.length > maxDiagnosticFrames
      )
        throw new ProtocolError();

      diagnostic.trace = raw.trace.map((item): DiagnosticFrame => {
        let frame = record(item);
        exactFields(frame, ['kind', 'span'], ['file']);
        if (
          (frame.kind !== 'call' && frame.kind !== 'import') ||
          (job.request.format === 'bundle' && frame.file === undefined)
        )
          throw new ProtocolError();

        let { span, file } = location(frame.file, frame.span);
        if (span === undefined) throw new ProtocolError();

        return { kind: frame.kind, span, ...(file === undefined ? {} : { file }) };
      });
    }
    if (raw.traceTruncated !== undefined) {
      if (raw.traceTruncated !== true || diagnostic.trace?.length !== maxDiagnosticFrames)
        throw new ProtocolError();

      diagnostic.traceTruncated = true;
    }
  } catch (error) {
    if (error instanceof ScriptFault && error.code === 'deadline')
      return failure(error.code, error.message);
    throw new ProtocolError();
  }
  return {
    ok: false,
    metrics,
    diagnostic,
    ...memory,
    ...(metadata.retire ? { retire: true } : {})
  };
};
