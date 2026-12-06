import type { DiagnosticPhase } from '../common/diagnostics';
import { diagnosticFor } from '../common/faults';
import type { Checkpoint } from '../common/types';
import { parseSource } from '../language/parser/parse';
import { validateParsedProgram, validateProgram } from '../language/validation/validate';
import { linkBundle } from '../modules/linker/linker';
import type { LinkedBundle } from '../modules/linker/model';
import { runProgram } from '../runtime/interpreter/execution';
import type { CoreRequest, ExecutionMetrics, ExecutionResult } from './types';

type CoreResult = ExecutionResult & { workerUnsafe?: true };

export let runCore = async (
  request: CoreRequest,
  invoke: (name: string, args: Uint8Array) => Promise<Uint8Array>,
  checkpoint: Checkpoint
): Promise<CoreResult> => {
  let started = performance.now();
  let metrics: ExecutionMetrics = {};
  let phase: DiagnosticPhase = 'worker';
  let unsafe: { workerUnsafe?: true } = {};

  try {
    checkpoint();

    let { program, input, format, limits } = request;
    let capabilities = new Map(request.capabilities.map(({ name, arity }) => [name, arity]));
    let capabilityFuel = new Map(
      request.capabilities.map(({ name, fuelCost }) => [name, fuelCost ?? 1])
    );
    let validated;
    let bundle: LinkedBundle | undefined;

    if (format === 'source') {
      phase = 'parse';
      let parsed = parseSource(program, limits, checkpoint);
      Object.assign(metrics, {
        parserWork: parsed.stats.work,
        parserBytes: parsed.stats.sourceBytes,
        parserTokens: parsed.stats.tokens,
        astNodes: parsed.stats.astNodes
      });
      phase = 'validation';
      validated = validateParsedProgram(parsed.program, capabilities, limits, checkpoint);
    } else if (format === 'bundle') {
      phase = 'link';
      bundle = linkBundle(program, limits, capabilities, checkpoint, metrics);
      validated = bundle.entry.program;
    } else {
      phase = 'validation';
      validated = validateProgram(program, capabilities, limits, checkpoint);
    }

    phase = 'runtime';
    let evaluationStarted = performance.now();
    let result = await runProgram(validated, {
      input,
      ...(bundle === undefined ? {} : { bundle }),
      limits,
      capabilities,
      capabilityFuel,
      checkpoint,
      invoke
    });
    if (bundle !== undefined) {
      metrics.evaluationMs = performance.now() - evaluationStarted;
      metrics.modulesInitialized = result.usage.modulesInitialized ?? 0;
      metrics.modulesFailed = result.usage.modulesFailed ?? 0;
      metrics.moduleCacheHits = result.usage.moduleCacheHits ?? 0;
    }
    if (!result.ok && result.workerUnsafe) unsafe.workerUnsafe = true;
    Object.assign(metrics, {
      fuelConsumed: result.usage.fuel,
      closures: result.usage.closures,
      boundMethods: result.usage.boundMethods,
      guestCalls: result.usage.guestCalls,
      regexCompiles: result.usage.regexCompiles,
      regexSearches: result.usage.regexSearches,
      regexScannedBytes: result.usage.regexScannedBytes,
      regexMatches: result.usage.regexMatches,
      peakBytes: result.usage.peakAccountedBytes,
      allocatedBytes: result.usage.cumulativeAllocatedBytes,
      externalCalls: result.usage.externalCalls,
      externalBytes: result.usage.externalBytes,
      activeMs: result.usage.activeMs
    });

    checkpoint();

    if (result.ok)
      return 'resultKind' in result
        ? { ok: true, resultKind: result.resultKind, metrics }
        : { ok: true, output: result.output, metrics };

    return {
      ok: false,
      diagnostic: result.fault.toDiagnostic(result.fault.phase, result.catchable),
      metrics,
      ...unsafe
    };
  } catch (error) {
    return { ok: false, diagnostic: diagnosticFor(error, phase), metrics, ...unsafe };
  } finally {
    metrics.wallMs = performance.now() - started;
  }
};
