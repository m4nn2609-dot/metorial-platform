import { ScriptFault } from '../../common/faults';
import type { Limits } from '../../common/limits';
import type { Checkpoint, Span } from '../../common/types';
import type { CapabilityNames } from '../../language/ast';
import type { LinkedBundle } from '../../modules/linker/model';
import type { Binding, GuestNamespace } from '../model';
import type { Value } from '../values/value';

export type ModuleInstance = {
  status: 'linked' | 'initializing' | 'initialized' | 'failed';
  namespace: GuestNamespace;
  cells: Map<string, Binding>;
  slot?: Value;
  failure?: unknown;
  failureFile?: string;
  failureSpan?: Span;
};

export type RuntimeOptions = {
  bundle?: LinkedBundle;
  input: Uint8Array;
  limits: Limits;
  capabilities: CapabilityNames;
  capabilityFuel?: ReadonlyMap<string, number>;
  checkpoint: Checkpoint;
  invoke: (name: string, args: Uint8Array) => Promise<Uint8Array>;
};

export type RuntimeUsage = {
  fuel: number;
  peakAccountedBytes: number;
  cumulativeAllocatedBytes: number;
  externalCalls: number;
  externalBytes: number;
  activeMs: number;
  closures: number;
  boundMethods: number;
  guestCalls: number;
  regexCompiles: number;
  regexSearches: number;
  regexScannedBytes: number;
  regexMatches: number;
  modulesInitialized?: number;
  modulesFailed?: number;
  moduleCacheHits?: number;
};

export type RuntimeResult =
  | { ok: true; output: Uint8Array; usage: RuntimeUsage }
  | { ok: true; resultKind: 'undefined'; usage: RuntimeUsage }
  | {
      ok: false;
      fault: ScriptFault;
      catchable?: boolean;
      usage: RuntimeUsage;
      workerUnsafe?: true;
    };
