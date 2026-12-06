import { types } from 'node:util';
import type { Limits } from '../../common/limits';
import { utf8Size } from '../../common/utf8';
import {
  bundleByteLimit,
  type BundleSource,
  formatFor,
  isData,
  isModulePath,
  rejectBundle
} from './files';

let encoder = new TextEncoder();

let own = (value: unknown[], key: number | 'length'): unknown => {
  let property = Object.getOwnPropertyDescriptor(value, key);
  if (!property || !Object.hasOwn(property, 'value')) return rejectBundle();
  return property.value;
};

let array = (value: unknown): unknown[] => {
  if (types.isProxy(value) || !Array.isArray(value)) return rejectBundle();
  return value;
};

export let encodeBundleBytes = (
  entry: string,
  files: readonly BundleSource[],
  limits: Limits,
  allowDataEntry = false,
  maximum = bundleByteLimit(limits)
): Uint8Array => {
  if (
    typeof entry !== 'string' ||
    !isModulePath(entry, limits) ||
    (!allowDataEntry && isData(formatFor(entry)))
  )
    return rejectBundle();
  let list = array(files);
  let count = own(list, 'length') as number;
  if (count < 1 || count > limits.bundleFiles) return rejectBundle();

  let total = 0;
  let dataBytes = 0;
  let length = 4 + entry.length;
  let paths = allowDataEntry ? new Set<string>() : undefined;
  let pairs: { path: string; source: string; size: number }[] = [];
  for (let index = 0; index < count; index++) {
    let pair = array(own(list, index));
    if (own(pair, 'length') !== 2) return rejectBundle();
    let path = own(pair, 0);
    let source = own(pair, 1);
    if (
      typeof path !== 'string' ||
      !isModulePath(path, limits) ||
      typeof source !== 'string' ||
      source.length > limits.sourceBytes
    )
      return rejectBundle();
    if (paths?.has(path)) return rejectBundle();
    paths?.add(path);
    let size = utf8Size(source);
    if (size < 0 || size > limits.sourceBytes || size > limits.bundleSourceBytes - total)
      return rejectBundle();

    if (isData(formatFor(path))) {
      if (size > limits.bundleDataBytes - dataBytes) return rejectBundle();
      dataBytes += size;
    }
    total += size;
    length += 6 + path.length + size;
    if (length > maximum) return rejectBundle();
    pairs.push({ path, source, size });
  }

  if (paths !== undefined) {
    if (!paths.has(entry)) return rejectBundle();
    for (let path of paths) {
      for (
        let slash = path.indexOf('/', 1);
        slash !== -1;
        slash = path.indexOf('/', slash + 1)
      ) {
        if (paths.has(path.slice(0, slash))) return rejectBundle();
      }
    }
  }

  let bytes = new Uint8Array(length);
  let view = new DataView(bytes.buffer);
  let offset = 0;
  let number = (size: number, width: 2 | 4) => {
    if (width === 2) view.setUint16(offset, size);
    else view.setUint32(offset, size);
    offset += width;
  };
  let pathBytes = (path: string) => {
    number(path.length, 2);
    offset += encoder.encodeInto(path, bytes.subarray(offset)).written;
  };

  number(count, 2);
  pathBytes(entry);
  for (let { path, source, size } of pairs) {
    pathBytes(path);
    number(size, 4);
    offset += encoder.encodeInto(source, bytes.subarray(offset)).written;
  }

  return bytes;
};
