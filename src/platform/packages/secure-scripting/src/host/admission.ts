import { types } from 'node:util';
import type { ExecutionIdentity } from '../capabilities/types';
import { ScriptFault } from '../common/faults';
import { wireByteLength } from '../wire/bytes';

export let checkBytes = (
  data: Uint8Array,
  limit: number,
  code: 'syntax' | 'input_limit' | 'representation' | 'admission'
): Uint8Array => {
  let length = wireByteLength(data);
  if (length < 0 || length > limit) {
    throw new ScriptFault(code, 'Invalid or oversized scripting byte input');
  }

  return data;
};

export let copyIdentity = (identity: ExecutionIdentity): ExecutionIdentity => {
  if (typeof identity !== 'object' || identity === null || types.isProxy(identity))
    throw new ScriptFault('permission', 'Invalid trusted execution identity');

  let { executionId, tenantId, principalId } = identity;

  for (let value of [executionId, tenantId, principalId]) {
    if (
      typeof value !== 'string' ||
      value.length === 0 ||
      value.length > 128 ||
      !/^[A-Za-z0-9._:@-]+$/u.test(value)
    ) {
      throw new ScriptFault('permission', 'Invalid trusted execution identity');
    }
  }

  return Object.freeze({ executionId, tenantId, principalId });
};
