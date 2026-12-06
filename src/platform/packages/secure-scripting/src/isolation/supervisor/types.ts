import type { Diagnostic } from '../../common/diagnostics';
import type { CoreRequest, ExecutionResult } from '../../engine/types';
import type { Isolation, Transport } from '../transport';

export type TenantAffinity = 'prefer' | 'dedicated';

export type WorkerRecycling = {
  maxAgeMs?: number;
  maxExecutions?: number;
  maxMemoryBytes?: number;
};

export type SupervisorOptions = {
  isolation: Isolation;
  workers?: number;
  maxActivePerWorker?: number;
  maxQueued?: number;
  tenantAffinity?: TenantAffinity;
  recycle?: WorkerRecycling;
};

export type SupervisedRequest = CoreRequest & { tenantId: string };

export type SupervisedInvoke = (
  name: string,
  args: Uint8Array,
  signal: AbortSignal
) => Promise<Uint8Array>;

export type ProcessSupervisor = {
  capacity: number;
  execute: (
    request: SupervisedRequest,
    invoke: SupervisedInvoke,
    signal?: AbortSignal
  ) => Promise<ExecutionResult>;
  close: () => Promise<void>;
};

export type Job = {
  id: number;
  request: SupervisedRequest;
  names: Set<string>;
  invoke: SupervisedInvoke;
  publish: (result: ExecutionResult) => void;
  started: number;
  deadline: number;
  bytes: number;
  call: number;
  externalBytes: number;
  awaiting: boolean;
  completed: boolean;
  controller: AbortController;
  worker?: Worker;
  cleanup?: () => void;
  grace?: ReturnType<typeof setTimeout>;
  externalTimer?: ReturnType<typeof setTimeout>;
  cancelled?: Diagnostic;
};

export type Worker = {
  transport: Transport;
  ready: boolean;
  timer: ReturnType<typeof setTimeout>;
  launched: number;
  active: Map<number, Job>;
  executions: number;
  memoryBytes: number;
  busyMs: number;
  busySince?: number;
  tenant?: string;
  draining?: true;
};

export type SupervisorInternals = {
  workerBusyBudgetMs?: number;
  lastExecutionId?: number;
  launchBackoffMs?: number;
};
