import type { Buffer } from 'node:buffer';
import { defaultLimits, resolveLimits } from '../../common/limits';
import type { CoreRequest } from '../../engine/types';
import { snapshotByteLimit } from '../../modules/snapshot/format';
import { exactFields, integer, readControl, record } from '../protocol/control';
import { maxControlBytes, ProtocolError, unpack } from '../protocol/frames';

export let decodeStart = (body: Buffer): CoreRequest => {
  let [metadataBytes, program, input] = unpack(
    body,
    maxControlBytes,
    defaultLimits.representationBytes,
    defaultLimits.inputBytes
  );
  if (!metadataBytes || !program || !input) throw new ProtocolError();
  let metadata = record(readControl(metadataBytes));
  exactFields(metadata, ['format', 'limits', 'capabilities']);
  let format = metadata.format;
  if (format !== 'source' && format !== 'ast' && format !== 'bundle')
    throw new ProtocolError();

  let rawLimits = record(metadata.limits);
  exactFields(rawLimits, Object.keys(defaultLimits));
  let limits = resolveLimits(rawLimits);
  if (
    program.byteLength >
      (format === 'source'
        ? limits.sourceBytes
        : format === 'ast'
          ? limits.representationBytes
          : snapshotByteLimit(limits)) ||
    input.byteLength > limits.inputBytes
  )
    throw new ProtocolError();

  if (!Array.isArray(metadata.capabilities) || metadata.capabilities.length > 128)
    throw new ProtocolError();
  let capabilities: CoreRequest['capabilities'] = [];
  for (let entry of metadata.capabilities as unknown[]) {
    let item = record(entry);
    exactFields(item, ['name'], ['arity', 'fuelCost']);
    let { name, arity, fuelCost } = item;
    if (typeof name !== 'string' || name.length < 1 || name.length > 256)
      throw new ProtocolError();
    capabilities.push({
      name,
      ...(arity === undefined ? {} : { arity: integer(arity, 0, defaultLimits.arguments) }),
      ...(fuelCost === undefined ? {} : { fuelCost: integer(fuelCost, 1, defaultLimits.fuel) })
    });
  }
  return { format, limits, capabilities, input, program };
};
