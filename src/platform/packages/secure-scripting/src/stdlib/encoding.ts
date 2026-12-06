import { Buffer } from 'node:buffer';
import { ScriptFault } from '../common/faults';
import type { Meter } from '../runtime/values/meter';
import type { Value } from '../runtime/values/value';
import { Values } from '../runtime/values/values';
import { exactArity, present, requireArray, requireInteger, requireString } from './checks';
import { preflightText, textBytes } from './text';

let decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
let encoder = new TextEncoder();
let base64 =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/][AQgw]==|[A-Za-z0-9+/]{2}[AEIMQUYcgkosw048]=)?$/u;
let hex = /^[A-Fa-f0-9]*$/u;

let encodeBinary = (meter: Meter, text: string): string => {
  meter.charge(1 + 2 * text.length);
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0xff)
      throw new ScriptFault('invalid_operation', 'Expected a Latin-1 binary string');
  }

  let length = Math.ceil(text.length / 3) * 4;
  preflightText(meter, length, length);
  meter.allocate(64 + text.length);

  return Buffer.from(text, 'latin1').toString('base64');
};

let decodeBinary = (meter: Meter, text: string): string => {
  meter.charge(1 + 2 * text.length);
  let digits = 0;
  let padding = 0;

  // Buffer accepts extra characters, so validate the forgiving Base64 grammar first.
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (code === 32 || code === 9 || code === 10 || code === 12 || code === 13) continue;
    if (code === 61) {
      padding++;
      continue;
    }

    let digit =
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      code === 43 ||
      code === 47;
    if (padding || !digit) throw new ScriptFault('invalid_operation', 'Invalid Base64 text');
    digits++;
  }

  if (digits % 4 === 1 || padding > 2 || (padding && (digits + padding) % 4 !== 0)) {
    throw new ScriptFault('invalid_operation', 'Invalid Base64 text');
  }

  // Buffer's allocation estimate includes whitespace, which can dominate the decoded size.
  meter.allocate(64 + text.length);
  let bytes = Buffer.from(text, 'base64');

  meter.charge(1 + bytes.length);
  let size = bytes.length;
  for (let byte of bytes) {
    if (byte >= 0x80) size++;
  }

  preflightText(meter, bytes.length, size);
  return bytes.toString('latin1');
};

export let encodingCall = (values: Values, name: string, args: readonly Value[]): Value => {
  exactArity(args, 1);
  let input = present(args[0]);
  let meter = values.meter;

  let read = () => {
    let entries = requireArray(input).items;
    meter.charge(1 + entries.length);
    meter.allocate(64 + entries.length);
    let bytes = new Uint8Array(entries.length);

    for (let i = 0; i < entries.length; i++) {
      let byte = requireInteger(present(entries[i]));
      if (byte < 0 || byte > 255)
        throw new ScriptFault('invalid_operation', 'Byte must be in range 0–255');
      bytes[i] = byte;
    }

    return bytes;
  };

  let write = (length: number, convert: () => Uint8Array) => {
    let output = values.array(length);
    meter.charge(1 + length);
    meter.allocate(64 + length);

    for (let byte of convert()) values.push(output, byte);
    return output;
  };

  switch (name) {
    case 'atob':
      return decodeBinary(meter, requireString(input));
    case 'btoa':
      return encodeBinary(meter, requireString(input));
    case 'Encoding.utf8Encode': {
      let inputText = requireString(input);
      return write(textBytes(meter, inputText), () => encoder.encode(inputText));
    }
    case 'Encoding.utf8Decode': {
      let bytes = read();
      if (bytes.length > meter.limits.stringBytes) {
        throw new ScriptFault('memory', 'Decoded UTF-8 string exceeds size limit');
      }
      meter.charge(bytes.length);
      meter.allocate(64 + bytes.length * 2);
      let decoded: string;
      try {
        decoded = decoder.decode(bytes);
      } catch {
        throw new ScriptFault('invalid_operation', 'Invalid UTF-8 bytes');
      }

      return values.string(decoded);
    }
    case 'Encoding.base64Encode':
    case 'Encoding.hexEncode': {
      let bytes = read();
      let base = name === 'Encoding.base64Encode';
      let size = base ? Math.ceil(bytes.length / 3) * 4 : bytes.length * 2;
      preflightText(meter, size, size);
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
        base ? 'base64' : 'hex'
      );
    }
    case 'Encoding.base64Decode':
    case 'Encoding.hexDecode': {
      let text = requireString(input);
      let base = name === 'Encoding.base64Decode';
      meter.charge(2 * text.length + 1);
      if (
        base
          ? text.length % 4 !== 0 || !base64.test(text)
          : text.length % 2 !== 0 || !hex.test(text)
      ) {
        throw new ScriptFault('invalid_operation', 'Invalid encoded bytes');
      }

      let length = base
        ? (text.length / 4) * 3 - (text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0)
        : text.length / 2;
      return write(length, () => Buffer.from(text, base ? 'base64' : 'hex'));
    }
    case 'Encoding.urlEncode': {
      let text = requireString(input);
      let bytes = textBytes(meter, text);
      let allowed = 0;
      for (let character of text) {
        meter.charge();
        if (character.length === 1 && /^[A-Za-z0-9_.!~*'()-]$/u.test(character)) allowed++;
      }

      let size = allowed + (bytes - allowed) * 3;
      preflightText(meter, size, size);
      return encodeURIComponent(text);
    }
    case 'Encoding.urlDecode': {
      let text = requireString(input);
      preflightText(meter, text.length, textBytes(meter, text));
      try {
        return decodeURIComponent(text);
      } catch {
        throw new ScriptFault('invalid_operation', 'Invalid URL component');
      }
    }
    default:
      throw new ScriptFault('internal', 'Unknown encoding operation');
  }
};
