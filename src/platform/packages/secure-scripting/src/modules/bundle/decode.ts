import { ScriptFault } from '../../common/faults';
import type { Limits } from '../../common/limits';
import type { Checkpoint } from '../../common/types';
import {
  bundleByteLimit,
  type BundleFile,
  formatFor,
  isCodeFile,
  isData,
  isModulePath,
  rejectBundle
} from './files';

let decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export let decodeBundle = (
  bytes: Uint8Array,
  limits: Limits,
  checkpoint: Checkpoint,
  charge: (work: number, memory?: number) => void,
  library?: string
): { entry: BundleFile; files: ReadonlyMap<string, BundleFile> } => {
  if (bytes.length > bundleByteLimit(limits)) return rejectBundle();
  let view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  let available = (size: number) => {
    if (size > bytes.length - offset) rejectBundle();
  };
  let number = (width: 2 | 4) => {
    available(width);
    let value = width === 2 ? view.getUint16(offset) : view.getUint32(offset);
    offset += width;

    return value;
  };
  let path = () => {
    let size = number(2);
    if (size > limits.modulePathBytes) return rejectBundle();
    available(size);
    charge(1 + size, 128 + size * 6);
    let value = text(bytes.subarray(offset, offset + size));
    offset += size;
    if (!isModulePath(value, limits)) return rejectBundle();

    return value;
  };

  let count = number(2);
  if (!count || count > limits.bundleFiles) return rejectBundle();
  let entryPath = path();
  let files = new Map<string, BundleFile>();
  let total = 0;
  let dataBytes = 0;
  charge(1, 128 + bytes.length);

  for (let index = 0; index < count; index++) {
    checkpoint();
    let key = path();
    if (files.has(key)) return rejectBundle();
    let size = number(4);
    if (size > limits.sourceBytes || size > limits.bundleSourceBytes - total)
      return rejectBundle();
    available(size);
    charge(1 + size, 128 + size * 2);
    let format = formatFor(key);
    if (isData(format)) {
      if (size > limits.bundleDataBytes - dataBytes) return rejectBundle();
      dataBytes += size;
    }

    let source = bytes.subarray(offset, offset + size);
    let decoded = text(source, library === undefined ? key : `${library}:${key}`);
    let file: BundleFile =
      format === 'json' || format === 'text'
        ? { path: key, format, text: decoded, bytes: size }
        : { path: key, format, source };
    offset += size;
    total += size;
    files.set(key, file);
  }

  if (offset !== bytes.length) return rejectBundle();
  for (let key of files.keys()) {
    for (let slash = key.indexOf('/', 1); slash !== -1; slash = key.indexOf('/', slash + 1)) {
      charge(1 + slash, 24 + slash * 2);
      if (files.has(key.slice(0, slash))) return rejectBundle();
    }
  }

  let entry = files.get(entryPath);
  if (entry === undefined || (library === undefined && !isCodeFile(entry)))
    return rejectBundle();
  return { entry, files };
};

let text = (bytes: Uint8Array, file?: string): string => {
  try {
    return decoder.decode(bytes);
  } catch {
    if (file !== undefined)
      throw new ScriptFault('admission', 'Virtual file is not valid UTF-8', undefined, file);

    return rejectBundle();
  }
};
