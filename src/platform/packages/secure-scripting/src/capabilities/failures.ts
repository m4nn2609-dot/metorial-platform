import { utf8Size } from '../common/utf8';

let codePattern = /^[A-Z][A-Z0-9_]{0,63}$/u;

export type CapabilityFailure = Readonly<{ kind: 'capabilityFailure'; code: string }>;

let declaredFailures = new WeakSet<CapabilityFailure>();

export let capabilityFailure = (code: string): CapabilityFailure => {
  if (!codePattern.test(code)) throw new TypeError('Invalid capability failure code');

  let failure: CapabilityFailure = Object.freeze({ kind: 'capabilityFailure', code });
  declaredFailures.add(failure);

  return failure;
};

export let isCapabilityFailure = (value: unknown): value is CapabilityFailure =>
  value !== null &&
  typeof value === 'object' &&
  declaredFailures.has(value as CapabilityFailure);

export let validExternalError = (code: unknown, message: unknown): code is string =>
  typeof code === 'string' &&
  codePattern.test(code) &&
  typeof message === 'string' &&
  message.length <= 256 &&
  !/[\u0000-\u001f\u007f]/u.test(message) &&
  utf8Size(message) >= 0 &&
  utf8Size(message) <= 512;

export let externalErrorRecord = (code: string, message: string) => ({
  ordinary: true,
  code,
  message
});

export let externalErrorBytes = (code: string, message: string): number =>
  utf8Size(JSON.stringify(externalErrorRecord(code, message)));

export class ExternalRejection extends Error {
  constructor(
    readonly code: string,
    readonly publicMessage: string
  ) {
    super('Capability reported a declared failure');
  }
}
