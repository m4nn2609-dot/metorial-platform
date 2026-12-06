import type { DiagnosticPhase } from '../../common/diagnostics';
import { ScriptFault } from '../../common/faults';
import type { Program } from '../../language/ast';
import { guestUndefined } from '../values/value';
import { CapabilityRuntime } from './capabilities';
import { GuestThrow } from './control';
import type { RuntimeOptions, RuntimeResult } from './types';

export class Execution extends CapabilityRuntime {
  run = async (program: Program): Promise<RuntimeResult> => {
    let phase: DiagnosticPhase = 'input';

    try {
      let bundle = this.options.bundle;
      if (bundle !== undefined) this.prepareModules(bundle);

      this.input = this.values.decode(
        this.options.input,
        this.options.limits.inputBytes,
        'input_limit'
      );
      phase = 'runtime';
      let result =
        bundle === undefined
          ? await this.inScope(null, async scope => {
              this.bindData(scope, 'input', this.input, false);
              return await this.statements(program.statements, scope);
            })
          : await this.initializeModule(bundle.entry);

      if (result !== null && result.kind !== 'return') {
        throw new ScriptFault('internal', 'Unexpected top-level control transfer');
      }

      phase = 'output';
      let value = result === null ? guestUndefined : result.value;
      if (value === guestUndefined) {
        this.options.checkpoint();
        return { ok: true, resultKind: 'undefined', usage: this.usage() };
      }

      let output = this.values.encode(
        value,
        this.options.limits.outputBytes,
        'type',
        'output_limit'
      );
      this.options.checkpoint();
      return { ok: true, output, usage: this.usage() };
    } catch (error) {
      let fault =
        error instanceof ScriptFault
          ? error
          : error instanceof GuestThrow
            ? new ScriptFault(
                'guest_throw',
                'Uncaught guest exception',
                undefined,
                undefined,
                error.phase
              )
            : new ScriptFault('internal', 'Interpreter failure');
      phase = fault.phase ?? phase;
      if (
        (fault.span === undefined && this.span !== undefined) ||
        (fault.file === undefined && this.file !== undefined)
      ) {
        fault = new ScriptFault(
          fault.code,
          fault.message,
          fault.span ?? this.span,
          fault.file ?? this.file,
          phase
        );
      }
      fault.phase ??= phase;
      if (error instanceof ScriptFault || error instanceof GuestThrow) {
        if (error.trace !== undefined) fault.trace = error.trace;
        if (error.traceTruncated === true) fault.traceTruncated = true;
      }
      return {
        ok: false,
        fault,
        catchable: (phase === 'runtime' || phase === 'capability') && this.ordinary(error),
        usage: this.usage()
      };
    }
  };

  close = (): void => {
    this.modules.clear();
    this.regex.close();
  };
}

export let runProgram = async (
  program: Program,
  options: RuntimeOptions
): Promise<RuntimeResult> => {
  let execution = new Execution(options);
  let result = await execution.run(program);
  try {
    execution.close();
  } catch {
    // Cleanup must never replace a terminal execution failure with a different category.
    if (result.ok) {
      return {
        ok: false,
        fault: new ScriptFault('internal', 'Interpreter cleanup failed'),
        usage: result.usage
      };
    }

    return { ...result, workerUnsafe: true };
  }

  return result;
};
