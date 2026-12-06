import { type Limits, resolveLimits } from '../common/limits';
import { encodeBundleBytes } from '../modules/bundle/encode';
import type { BundleSource } from '../modules/bundle/files';
import { valueWireOptions, type WireValue } from '../wire/options';
import { decodeWire } from '../wire/reader';
import { encodeWire } from '../wire/writer';

export let encodeData = (value: WireValue, limits?: Partial<Limits>): Uint8Array => {
  let policy = resolveLimits(limits);

  return encodeWire(value, valueWireOptions(policy, policy.inputBytes, 'input_limit'));
};

export let decodeData = (bytes: Uint8Array, limits?: Partial<Limits>): WireValue => {
  let policy = resolveLimits(limits);

  return decodeWire(bytes, valueWireOptions(policy, policy.outputBytes, 'output_limit'));
};

export let encodeBundle = (
  entry: string,
  files: readonly BundleSource[],
  limits?: Partial<Limits>
): Uint8Array => encodeBundleBytes(entry, files, resolveLimits(limits));
