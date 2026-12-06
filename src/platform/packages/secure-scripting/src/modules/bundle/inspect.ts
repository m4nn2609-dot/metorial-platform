import type { Limits } from '../../common/limits';
import type { Checkpoint } from '../../common/types';
import { bundleByteLimit, formatFor, isData, rejectBundle } from './files';

// Scan the framing before a host snapshot is copied. Integer-indexed byte reads
// avoid overridden typed-array properties. Paths and source text are decoded in the worker.
export let inspectBundle = (
  bytes: Uint8Array,
  length: number,
  limits: Limits,
  checkpoint: Checkpoint,
  visit?: (pathOffset: number, pathLength: number, sourceLength: number) => void
): { files: number; sourceBytes: number; dataBytes: number } => {
  if (length > bundleByteLimit(limits)) return rejectBundle();
  let offset = 0;
  let available = (size: number) => {
    if (size > length - offset) rejectBundle();
  };
  let number = (width: 2 | 4) => {
    available(width);
    let value = 0;
    for (let index = 0; index < width; index++) value = value * 256 + bytes[offset++]!;
    return value;
  };
  let pathLength = () => {
    let size = number(2);
    if (!size || size > limits.modulePathBytes) return rejectBundle();
    available(size);
    return size;
  };

  let count = number(2);
  if (!count || count > limits.bundleFiles) return rejectBundle();
  let entryLength = pathLength();
  offset += entryLength;
  let total = 0;
  let dataBytes = 0;
  for (let index = 0; index < count; index++) {
    checkpoint();
    let size = pathLength();
    let start = offset;
    offset += size;
    let sourceLength = number(4);
    if (sourceLength > limits.sourceBytes || sourceLength > limits.bundleSourceBytes - total)
      return rejectBundle();
    available(sourceLength);
    let path = '';
    for (let index = start; index < start + size; index++)
      path += String.fromCharCode(bytes[index]!);
    if (isData(formatFor(path))) {
      if (sourceLength > limits.bundleDataBytes - dataBytes) return rejectBundle();
      dataBytes += sourceLength;
    }
    visit?.(start, size, sourceLength);
    total += sourceLength;
    offset += sourceLength;
  }
  if (offset !== length) rejectBundle();
  return { files: count, sourceBytes: total, dataBytes };
};

export let bundleFileSize = (
  bytes: Uint8Array,
  path: string,
  limits: Limits,
  checkpoint: Checkpoint
): number | undefined => {
  let found: number | undefined;
  inspectBundle(bytes, bytes.length, limits, checkpoint, (offset, size, sourceLength) => {
    if (size !== path.length) return;
    for (let index = 0; index < size; index++) {
      if (bytes[offset + index] !== path.charCodeAt(index)) return;
    }
    found = sourceLength;
  });
  return found;
};
