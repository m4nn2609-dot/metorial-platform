import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultLimits, resolveLimits } from '../dist/common/limits.js';
import { Meter } from '../dist/runtime/values/meter.js';

test(
  '[R01] each configured limit enforces its inclusive integer policy',
  { timeout: 2000 },
  () => {
    for (let [name, maximum] of Object.entries(defaultLimits)) {
      let minimum = name === 'externalCalls' ? 0 : 1;
      let describe = value => `${name} = ${value}`;
      for (let allowed of new Set([minimum, maximum - 1, maximum])) {
        let request = { [name]: allowed };
        let resolved = resolveLimits(request);
        assert.equal(resolved[name], allowed, describe(allowed));
        request[name] = maximum;
        assert.equal(resolved[name], allowed, describe(allowed));
      }
      for (let denied of [minimum - 1, maximum + 1, 0.5, Infinity, NaN, 2 ** 53, '1']) {
        assert.throws(
          () => resolveLimits({ [name]: denied }),
          { name: 'RangeError', message: /within host policy/ },
          describe(denied)
        );
      }
    }
  }
);

test(
  '[R02] fuel, memory and cumulative allocation preflights preserve exact counters',
  { timeout: 2000 },
  () => {
    for (let [name, use, counter, code] of [
      ['fuel', 'charge', 'fuel', 'fuel'],
      ['memoryBytes', 'allocate', 'allocated', 'memory'],
      ['allocationBytes', 'allocate', 'allocated', 'memory']
    ]) {
      let meter = new Meter(resolveLimits({ [name]: 4 }), () => {});
      meter[use](3);
      assert.equal(meter[counter], 3, name);
      meter[use](1);
      assert.equal(meter[counter], 4, name);
      assert.throws(() => meter[use](1), { code, message: new RegExp(name, 'u') });
      assert.equal(meter[counter], 4, name);
    }
  }
);
