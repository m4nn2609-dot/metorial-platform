import type { DiagnosticFrame, DiagnosticPhase } from '../../common/diagnostics';
import { ScriptFault } from '../../common/faults';
import type { Expression } from '../../language/ast';
import type { Value } from '../values/value';

export let shortCircuit = Symbol('optional chain halted');
export let errorNames = Object.freeze({
  Error: true,
  TypeError: true,
  RangeError: true,
  SyntaxError: true,
  ExternalError: true
});

export type Control =
  { kind: 'return'; value: Value } | { kind: 'continue' } | { kind: 'break' };

export type Call = Extract<Expression, { kind: 'call' }>;

export type MemberNode = Extract<Expression, { kind: 'member' | 'privateMember' }>;

export type ChainValue = Value | typeof shortCircuit;

export type Reference = {
  read: () => Value | Promise<Value>;
  write: (value: Value) => void | Promise<void>;
};

export class FatalBoundaryFault extends ScriptFault {}

export class GuestThrow {
  trace?: DiagnosticFrame[];
  traceTruncated?: true;

  constructor(
    readonly value: Value,
    readonly phase: DiagnosticPhase = 'runtime'
  ) {}
}

export let copyModuleFailure = (error: unknown): ScriptFault | GuestThrow => {
  let copy: ScriptFault | GuestThrow;
  if (error instanceof GuestThrow) copy = new GuestThrow(error.value, error.phase);
  else if (error instanceof ScriptFault)
    copy = new ScriptFault(error.code, error.message, error.span, error.file, error.phase);
  else throw new ScriptFault('integrity', 'Invalid cached module failure');

  if (error.trace !== undefined) copy.trace = error.trace.slice();
  if (error.traceTruncated === true) copy.traceTruncated = true;
  return copy;
};
