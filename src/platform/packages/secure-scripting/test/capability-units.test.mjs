import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileCapabilities } from '../dist/capabilities/registry.js';
import { TenantLimiter } from '../dist/capabilities/tenant-limiter.js';

let windowMs = 60_000;
let concurrency = { code: 'external_limit', message: 'Capability concurrency limit exceeded' };

test('the tenant limiter bounds global and per-tenant concurrency', () => {
  let limiter = new TenantLimiter(2, 1, 100);

  let releaseA = limiter.reserve('a', 0);
  assert.throws(() => limiter.reserve('a', 0), concurrency);
  let releaseB = limiter.reserve('b', 0);
  assert.throws(() => limiter.reserve('c', 0), concurrency);

  releaseA();
  let releaseA2 = limiter.reserve('a', 0);
  releaseA2();
  releaseB();
  limiter.reserve('c', 0)();
});

test('the tenant limiter enforces a fixed rate window per tenant', () => {
  let limiter = new TenantLimiter(10, 10, 2);

  limiter.reserve('a', 0)();
  limiter.reserve('a', windowMs - 1)();
  assert.throws(() => limiter.reserve('a', windowMs - 1), {
    code: 'external_limit',
    message: 'Tenant capability rate exceeded'
  });
  limiter.reserve('b', windowMs - 1)();

  limiter.reserve('a', windowMs)();
  limiter.reserve('a', windowMs)();
  assert.throws(() => limiter.reserve('a', windowMs), {
    message: 'Tenant capability rate exceeded'
  });
});

test('the tenant limiter caps tracked windows without locking out new tenants', () => {
  let limiter = new TenantLimiter(10, 10, 1);
  let limited = { code: 'external_limit', message: 'Tenant capability rate exceeded' };

  for (let index = 0; index < 2048; index++) limiter.reserve(`tenant-${index}`, index)();
  limiter.reserve('late', 2048)();
  assert.throws(() => limiter.reserve('late', 2049), limited);
  assert.throws(() => limiter.reserve('tenant-2047', 2049), limited);

  limiter.reserve('tenant-0', 2049)();
  assert.throws(() => limiter.reserve('tenant-0', 2050), limited);

  limiter.reserve('tenant-2047', windowMs + 2047)();
  assert.throws(() => limiter.reserve('late', windowMs + 2047), limited);
});

test('a detached lease frees global concurrency but keeps the tenant slot until release', () => {
  let limiter = new TenantLimiter(1, 1, 100);

  let lease = limiter.reserve('stuck', 0);
  assert.throws(() => limiter.reserve('other', 0), concurrency);
  lease.detach();
  lease.detach();
  assert.throws(() => limiter.reserve('stuck', 0), concurrency);
  let other = limiter.reserve('other', 0);
  assert.throws(() => limiter.reserve('third', 0), concurrency);

  other();
  lease();
  lease();
  limiter.reserve('stuck', 0)();
  limiter.reserve('third', 0)();
});

test('the capability registry validates definitions before admitting them', () => {
  let definition = {
    name: 'crm.lookup',
    args: ['string'],
    result: 'string',
    maxCalls: 1,
    timeoutMs: 10,
    authorize: () => true,
    handle: value => value
  };

  let registry = compileCapabilities([definition]);
  let entry = registry.get('crm.lookup');
  assert.equal(entry.responseFormat, 'data');
  assert.equal(entry.fuelCost, 1);
  assert.ok(Object.isFrozen(entry));
  assert.equal(
    compileCapabilities([{ ...definition, handle: undefined, handleWire: v => v }]).get(
      'crm.lookup'
    ).responseFormat,
    'wire'
  );

  for (let invalid of [
    { ...definition, name: 'input' },
    { ...definition, authorize: undefined },
    { ...definition, handle: undefined },
    { ...definition, handleWire: v => v },
    { ...definition, ordinaryErrors: { lowercase: 'no' } }
  ]) {
    assert.throws(() => compileCapabilities([invalid]), TypeError);
  }
  assert.throws(() => compileCapabilities([definition, definition]), TypeError);
  assert.throws(() => compileCapabilities([{ ...definition, maxCalls: 0 }]), RangeError);
  assert.throws(
    () => compileCapabilities(Array.from({ length: 129 }, () => definition)),
    RangeError
  );
});
