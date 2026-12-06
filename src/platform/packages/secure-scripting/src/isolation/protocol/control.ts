import { Buffer } from 'node:buffer';
import { decodeWire } from '../../wire/reader';
import { maxControlBytes, ProtocolError } from './frames';

export let control = (value: unknown) => {
  let body = Buffer.from(JSON.stringify(value));
  if (body.byteLength > maxControlBytes) throw new ProtocolError();
  return body;
};

export let readControl = (bytes: Uint8Array): unknown => {
  if (bytes.byteLength > maxControlBytes) throw new ProtocolError();
  try {
    let text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    let value = decodeWire(bytes, {
      bytes: maxControlBytes,
      depth: 8,
      items: 4_096,
      stringBytes: 2_048,
      arrayLength: 128,
      objectEntries: 128
    });
    if (JSON.stringify(value) !== text) throw new ProtocolError();
    return value;
  } catch {
    throw new ProtocolError();
  }
};

export let record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ProtocolError();
  return value as Record<string, unknown>;
};

export let exactFields = (
  value: Record<string, unknown>,
  required: string[],
  optional: string[] = []
) => {
  if (
    required.some(key => !Object.hasOwn(value, key)) ||
    Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))
  )
    throw new ProtocolError();
};

export let integer = (value: unknown, min: number, max: number): number => {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new ProtocolError();
  }
  return value;
};
