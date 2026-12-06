import { ScriptFault } from '../../common/faults';
import type { Limits } from '../../common/limits';
import type { Checkpoint } from '../../common/types';
import { wireByteLength } from '../../wire/bytes';
import {
  bundleByteLimit,
  type BundleSource,
  isModulePath,
  rejectBundle
} from '../bundle/files';
import { bundleFileSize, inspectBundle } from '../bundle/inspect';

export let encoder = new TextEncoder();
export let rootPath = '/main.ms';
let segment = /^[A-Za-z0-9_-]+(?![\s\S])/u;

export type InternalModuleSource = string | { entry: string; files: readonly BundleSource[] };

export type Library = { name: string; bytes: Uint8Array };

export let isInternalName = (name: string, limits: Limits): boolean => {
  if (name.length === 0 || name.length > limits.internalModuleNameBytes) return false;

  let scoped = name.startsWith('@');
  let parts = (scoped ? name.slice(1) : name).split('/');
  return (!scoped || parts.length > 1) && parts.every(part => segment.test(part));
};

export let isModuleSnapshot = (bytes: Uint8Array): boolean => bytes[0] === 0 && bytes[1] === 0;

export let snapshotByteLimit = (limits: Limits): number =>
  bundleByteLimit(limits) +
  10 +
  limits.internalModules * (10 + limits.modulePathBytes + limits.internalModuleNameBytes);

export let sourceBundle = (source: Uint8Array, limits: Limits): Uint8Array => {
  let length = wireByteLength(source);
  if (!isModulePath(rootPath, limits) || length < 0 || length > limits.bundleSourceBytes)
    rejectBundle();
  let bytes = new Uint8Array(10 + rootPath.length * 2 + length);
  let view = new DataView(bytes.buffer);
  view.setUint16(0, 1);
  view.setUint16(2, rootPath.length);
  encoder.encodeInto(rootPath, bytes.subarray(4));
  view.setUint16(4 + rootPath.length, rootPath.length);
  encoder.encodeInto(rootPath, bytes.subarray(6 + rootPath.length));
  view.setUint32(6 + rootPath.length * 2, length);
  bytes.set(source, 10 + rootPath.length * 2);
  return bytes;
};

export let snapshotSections = (
  bytes: Uint8Array,
  limits: Limits,
  checkpoint: Checkpoint
): { root: Uint8Array; libraries: Library[] } => {
  if (!isModuleSnapshot(bytes)) return { root: bytes, libraries: [] };
  if (bytes.length > snapshotByteLimit(limits) || bytes.length < 8) return rejectBundle();

  let view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 4;
  let section = (size: number) => {
    if (size === 0 || size > bytes.length - offset) return rejectBundle();
    let part = bytes.subarray(offset, offset + size);
    offset += size;
    return part;
  };
  let frame = () => {
    if (bytes.length - offset < 4) return rejectBundle();
    let size = view.getUint32(offset);
    offset += 4;
    return section(size);
  };

  let count = view.getUint16(2);
  if (!count || count > limits.internalModules) return rejectBundle();
  let root = frame();
  let libraries: Library[] = [];
  let names = new Set<string>();
  for (let index = 0; index < count; index++) {
    checkpoint();
    let length = bytes[offset++];
    if (length === undefined || length > limits.internalModuleNameBytes) return rejectBundle();
    let name = String.fromCharCode(...section(length));

    if (!isInternalName(name, limits) || names.has(name)) return rejectBundle();
    names.add(name);
    libraries.push({ name, bytes: frame() });
  }
  if (offset !== bytes.length) return rejectBundle();
  return { root, libraries };
};

export let checkAggregate = (
  sections: readonly Uint8Array[],
  limits: Limits,
  checkpoint: Checkpoint
) => {
  let total = { files: 0, sourceBytes: 0, dataBytes: 0 };
  for (let bytes of sections) {
    checkpoint();
    let length = wireByteLength(bytes);
    if (length < 0) return rejectBundle();
    let counts = inspectBundle(bytes, length, limits, checkpoint);
    total.files += counts.files;
    total.sourceBytes += counts.sourceBytes;
    total.dataBytes += counts.dataBytes;

    if (
      total.files > limits.bundleFiles ||
      total.sourceBytes > limits.bundleSourceBytes ||
      total.dataBytes > limits.bundleDataBytes
    )
      throw new ScriptFault(
        'admission',
        'Virtual source snapshot exceeds aggregate bundle limits'
      );
  }
  return total;
};

export let inspectModuleSnapshot = (
  bytes: Uint8Array,
  limits: Limits,
  checkpoint: Checkpoint
) => {
  let { root, libraries } = snapshotSections(bytes, limits, checkpoint);
  let counts = checkAggregate(
    [root, ...libraries.map(library => library.bytes)],
    limits,
    checkpoint
  );
  return { root, libraries, counts };
};

export let snapshotFileSize = (
  bytes: Uint8Array,
  file: string,
  limits: Limits,
  checkpoint: Checkpoint
): number | undefined => {
  let colon = file.indexOf(':');
  let name = colon === -1 ? undefined : file.slice(0, colon);
  let path = colon === -1 ? file : file.slice(colon + 1);
  if (!isModulePath(path, limits) || (name !== undefined && !isInternalName(name, limits)))
    return undefined;

  let { root, libraries } = snapshotSections(bytes, limits, checkpoint);
  let bundle =
    name === undefined ? root : libraries.find(library => library.name === name)?.bytes;
  return bundle === undefined ? undefined : bundleFileSize(bundle, path, limits, checkpoint);
};
