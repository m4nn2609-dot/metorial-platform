import type { Diagnostic } from '../common/diagnostics';
import type { Limits } from '../common/limits';
import type { ModuleMetrics } from '../modules/linker/model';

export type CapabilityReference = { name: string; arity?: number; fuelCost?: number };

export type CoreRequest = {
  program: Uint8Array;
  format: 'source' | 'ast' | 'bundle';
  input: Uint8Array;
  limits: Limits;
  capabilities: CapabilityReference[];
};

export type ExecutionMetrics = ModuleMetrics & {
  fuelConsumed?: number;
  closures?: number;
  boundMethods?: number;
  guestCalls?: number;
  regexCompiles?: number;
  regexSearches?: number;
  regexScannedBytes?: number;
  regexMatches?: number;
  peakBytes?: number;
  allocatedBytes?: number;
  externalCalls?: number;
  externalBytes?: number;
  activeMs?: number;
  wallMs?: number;
  parserWork?: number;
  parserBytes?: number;
  parserTokens?: number;
  astNodes?: number;
};

export type ExecutionResult =
  | { ok: true; output: Uint8Array; metrics: ExecutionMetrics }
  | { ok: true; resultKind: 'undefined'; metrics: ExecutionMetrics }
  | { ok: false; diagnostic: Diagnostic; metrics: ExecutionMetrics };
