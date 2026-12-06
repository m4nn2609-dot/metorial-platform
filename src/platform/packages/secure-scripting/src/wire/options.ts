import type { ErrorCode } from '../common/diagnostics';
import type { Limits } from '../common/limits';
import type { Checkpoint } from '../common/types';

export type WireValue =
  null | boolean | number | string | WireValue[] | { [key: string]: WireValue };

export type WireOptions = {
  bytes: number;
  depth: number;
  items: number;
  stringBytes: number;
  arrayLength: number;
  objectEntries: number;
  numberChars?: number;
  locations?: boolean;
  item?: () => void;
  code?: ErrorCode;
  limitCode?: ErrorCode;
  checkpoint?: Checkpoint;
  charge?: (units: number) => void;
  allocate?: (bytes: number) => void;
};

export let valueWireOptions = (
  limits: Limits,
  bytes: number,
  code: ErrorCode
): WireOptions => ({
  bytes,
  code,
  depth: limits.valueDepth,
  items: limits.wireItems,
  stringBytes: limits.stringBytes,
  arrayLength: limits.arrayLength,
  objectEntries: limits.objectEntries
});
