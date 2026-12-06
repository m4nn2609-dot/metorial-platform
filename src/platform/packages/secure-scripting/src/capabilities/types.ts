import type { WireValue } from '../wire/options';
import type { CapabilityFailure } from './failures';
import type { DataCheck, Schema } from './schema';

export type ExecutionIdentity = Readonly<{
  executionId: string;
  tenantId: string;
  principalId: string;
}>;

export type CapabilityContext = Readonly<
  ExecutionIdentity & { signal: AbortSignal; deadline: number }
>;

export type CapabilityHandler<T> = (
  args: WireValue[],
  context: CapabilityContext
) => T | CapabilityFailure | Promise<T | CapabilityFailure>;

export type CapabilityDefinition = {
  name: string;
  args: readonly Schema[];
  result: Schema;
  maxCalls: number;
  timeoutMs: number;
  fuelCost?: number;
  argumentBytes?: number;
  responseBytes?: number;
  authorize: (
    args: readonly WireValue[],
    context: CapabilityContext
  ) => boolean | Promise<boolean>;
  ordinaryErrors?: Readonly<Record<string, string>>;
} & (
  | { handle: CapabilityHandler<WireValue>; handleWire?: never }
  | { handle?: never; handleWire: CapabilityHandler<Uint8Array> }
);

export type CapabilityAudit = Readonly<
  ExecutionIdentity & {
    capability: string;
    outcome: 'succeeded' | 'denied' | 'failed' | 'cancelled';
    argumentBytes: number;
    responseBytes: number;
    durationMs: number;
  }
>;

export type GatewayOptions = {
  capabilities?: readonly CapabilityDefinition[];
  audit?: (event: CapabilityAudit) => void;
  maxPending?: number;
  maxPendingPerTenant?: number;
  maxCallsPerTenantPerMinute?: number;
};

export type RegisteredCapability = Readonly<{
  name: string;
  args: DataCheck[];
  result: DataCheck;
  maxCalls: number;
  timeoutMs: number;
  fuelCost: number;
  argumentBytes: number;
  responseBytes: number;
  authorize: CapabilityDefinition['authorize'];
  ordinaryErrors: ReadonlyMap<string, string>;
  responseFormat: 'data' | 'wire';
  handle: CapabilityHandler<WireValue | Uint8Array>;
}>;
