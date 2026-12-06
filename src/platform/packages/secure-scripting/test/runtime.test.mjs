import assert from 'node:assert/strict';
import test from 'node:test';
import { ScriptFault } from '../dist/common/faults.js';
import { resolveLimits } from '../dist/common/limits.js';
import { parseSource } from '../dist/language/parser/parse.js';
import { runProgram } from '../dist/runtime/interpreter/execution.js';
import { Meter } from '../dist/runtime/values/meter.js';
import { Values } from '../dist/runtime/values/values.js';
import { guestUndefined } from '../dist/runtime/values/value.js';

let encoder = new TextEncoder();
let decoder = new TextDecoder();
let bytes = value => encoder.encode(JSON.stringify(value));
let read = payload => JSON.parse(decoder.decode(payload));

let run = (source, overrides = {}) =>
  runProgram(parseSource(source, resolveLimits()).program, {
    input: bytes(null),
    limits: resolveLimits(),
    capabilities: new Map(),
    checkpoint: () => undefined,
    invoke: async () => assert.fail('Unexpected capability dispatch'),
    ...overrides
  });

let output = async (source, overrides) => {
  let result = await run(source, overrides);
  assert.equal(result.ok, true, result.fault?.message);

  if ('resultKind' in result) {
    assert.equal(result.resultKind, 'undefined');
    assert.equal(Object.hasOwn(result, 'output'), false);
    return undefined;
  }
  return read(result.output);
};

let failure = async (source, code, overrides) => {
  let result = await run(source, overrides);
  assert.equal(result.ok, false);
  assert.equal(result.fault.code, code, result.fault.message);
  assert.ok(result.usage.fuel >= 0);
  assert.ok(result.usage.activeMs >= 0);

  return result;
};

let conformance = [
  [
    'arithmetic precedence and relation',
    'return [2+3*4, (2+3)*4, -5%3, 10/2, 1 < 2, 2 <= 2, 1 > 2, "b" >= "a"];',
    [14, 20, -2, 5, true, true, false, true]
  ],
  [
    'strict equality and canonical zero',
    'return [-0, -0 == 0, true !== 1, null != 0, "0" === 0, "a" != "a", "a" === "a"];',
    [0, true, true, true, false, false, true]
  ],
  [
    'boolean operators and short circuit',
    'return [!false, true && false, false || true, false && (1/0==0), true || (1/0==0)];',
    [true, false, true, false, true]
  ],
  [
    'bindings, mutations and block shadowing',
    'let x=2; { let x=0; x++; } let y=x; y+=3; x--; y-=x; x=y; return x;',
    4
  ],
  [
    'array capacity, append, aliases and identity',
    'let a=[1]; let b=a; b[1]=2; let len=b.push(3); a[0]+=4; return [a, len, a==b, []===[], a.length];',
    [[5, 2, 3], 3, true, false, 3]
  ],
  [
    'object data keys and identity',
    'let a={ "__proto__": 1, prototype: 2, constructor: 3 }; let b=a; a["constructor"]++; a.extra=true; return [a.__proto__, b.prototype, b.constructor, b.extra, a==b, a=={}];',
    [1, 2, 4, true, true, false]
  ],
  [
    'strings and code units',
    'let x="  𐀀 "; x+= "  "; return [(x.trim()).length, x.trim(), x.length];',
    [2, '𐀀', 7]
  ],
  [
    'assignment evaluation order',
    'let i=0; let key=()=>{i++; return 0;}; let rhs=()=>{i++;return i;}; let a=[2]; a[key()]+=rhs(); return [a[0], i];',
    [4, 2]
  ],
  [
    'function exact arity, scopes and captures',
    'let sum=0; let add=(x, y)=>{ let bump=()=>{sum+=x+y;}; bump(); return sum;}; return [add(2, 1), add(10, 4), sum];',
    [3, 17, 17]
  ],
  [
    'lexical lookup across caller shadow',
    'let x=2; let f=()=>{return x;}; let g=(x)=>{return f();}; return g(100);',
    2
  ],
  [
    'declaration-time visibility amid later shadowing',
    'let x=1; { let read=()=>{return x;}; let x=2; return [read(), x]; }',
    [1, 2]
  ],
  [
    'declaration-time binding cells stay mutable',
    'let x=1; let read=()=>{return x;}; x=2; return read();',
    2
  ],
  [
    'lexical visibility cutoff freezes multiple ancestors',
    'let x=1; { { let read=()=>{let inner=()=>{return x;}; return inner();}; let x=2; return [read(), x]; } }',
    [1, 2]
  ],
  [
    'recursion with separate frames',
    'let fac=(n)=>{ if(n<=1) {return 1;} return n*fac(n-1);}; return fac(5);',
    120
  ],
  [
    'mutually recursive calls through nested definitions',
    'let f=(n)=>{ let g=(x)=>{return f(x-1);}; if(n==0){return 9;} return g(n);}; return f(4);',
    9
  ],
  [
    'conditional statements',
    'let f=(x)=>{if(x==1){return "one";}else if(x==2){return "two";}else{return "other";}}; return [f(1),f(2),f(3)];',
    ['one', 'two', 'other']
  ],
  [
    'while and do-while ordering',
    'let n=0; while(false){n=50;} do {n++; if(n<3){continue;}} while(n<3); do {n++;}while(false); return n;',
    4
  ],
  [
    'loop-local break and continue',
    'let n=0; for(let i=0;i<5;i++){if(i==2){continue;}for(;;){n+=i;break;}} return n;',
    8
  ],
  [
    'while and do-while break',
    'let n=0; while(true){n++;break;} do {n++;break;}while(1/0==0); return n;',
    2
  ],
  [
    'for-of captures bounded snapshot',
    'let a=[1,2,3]; let n=0; for(let x of a){a.push(9); if(x==1){continue;} n+=x; if(x==2){break;}} for(let x of []){n=100;} return [n,a];',
    [2, [1, 2, 3, 9, 9]]
  ],
  [
    'return unwinds only current function',
    'let f=()=>{while(true){for (let x of [3]) {return x;}}}; let g=()=>{do{return f();}while(false);}; return [g(), true];',
    [3, true]
  ],
  [
    'missing completions produce guest undefined',
    'let f=()=>{}; let g=()=>{return;}; return [f() == undefined,g() == undefined];',
    [true, true]
  ],
  ['bare top-level return', 'return;', undefined],
  ['end of program', 'let x=2;', undefined]
];

for (let [name, source, expected] of conformance) {
  test(name, async () => assert.deepEqual(await output(source), expected));
}

let runtimeErrors = [
  ['return 2+"2";', 'type'],
  ['return false-1;', 'type'],
  ['return 7 < "1";', 'type'],
  ['return -false;', 'type'],
  ['return !1;', 'type'],
  ['return true && 3;', 'type'],
  ['if(1) {return 0;}', 'type'],
  ['for(let x of {}){return x;}', 'type'],
  ['return 1/0;', 'invalid_operation'],
  ['return 1%0;', 'invalid_operation'],
  ['return 1e308*1e308;', 'invalid_operation'],
  ['return [1]["0"];', 'invalid_operation'],
  ['return [1][-1];', 'invalid_operation'],
  ['return [1][0.5];', 'invalid_operation'],
  ['return [1][9007199254740992];', 'invalid_operation'],
  ['let a=[]; a[2]=1;', 'invalid_operation'],
  ['let a=[]; a.length=0;', 'invalid_operation'],
  ['return {x: 1}[1];', 'type'],
  ['return "str"[0];', 'type'],
  ['return null.length;', 'type'],
  ['let x=false; x.trim();', 'type'],
  ['let o={}; o.push(1);', 'type'],
  ['let x=1; x[0]=2;', 'type'],
  ['let a=[]; a.push(a);', 'invalid_operation'],
  ['let a={}; let b=[a]; a.b=b;', 'invalid_operation']
];

for (let [source, code] of runtimeErrors) {
  test(`rejects ${source}`, () => failure(source, code));
}

test('removing a parent edge permits a later reverse edge', async () => {
  assert.deepEqual(await output('let a=[]; let b=[a]; b[0]=7; a.push(b); return a;'), [[7]]);
});

test('removing one of several references to the same parent retains the edge', async () => {
  await failure('let a=[]; let b=[a,a]; b[0]=7; a.push(b);', 'invalid_operation');
});

test('value depth applies through aliases and every parent path', async () => {
  let source = 'let leaf=[]; let top=[leaf]; leaf.push([1]); return top;';
  assert.deepEqual(await output(source, { limits: resolveLimits({ valueDepth: 3 }) }), [
    [[1]]
  ]);
  await failure(source, 'depth', { limits: resolveLimits({ valueDepth: 2 }) });
});

test('input imports detached keys and rejects malformed wire payloads', async () => {
  let input = encoder.encode('{"__proto__":"guest","x":{"n":3}}');
  assert.deepEqual(
    await output('input.x.n++; return [input.__proto__, input.x];', { input }),
    ['guest', { n: 4 }]
  );
  assert.equal(read(input).x.n, 3);

  for (let input of [
    encoder.encode('{"n":1,"n":2}'),
    encoder.encode('{"text":"\\udc00"}'),
    encoder.encode('1e1000'),
    Uint8Array.of(0xff)
  ]) {
    await failure('return 0;', 'input_limit', { input });
  }
});

test('infinite empty loops, loops with continue and zero-argument recursion terminate', async () => {
  for (let source of ['while(true){}', 'for(;;){continue;}', 'do {}while(true);']) {
    await failure(source, 'fuel', { limits: resolveLimits({ fuel: 500 }) });
  }
  await failure('let f=()=>{return f();}; return f();', 'depth', {
    limits: resolveLimits({ callDepth: 2 })
  });
  assert.equal(
    await output('let f=()=>{return 7;}; return f();', {
      limits: resolveLimits({ callDepth: 1 })
    }),
    7
  );
});

test('monotonic meter enforces exact limits before the unaffordable operation', async () => {
  let source = 'let a=[]; a.push(input); return a;';
  let baseline = await run(source);
  assert.equal(baseline.ok, true);
  let { fuel, peakAccountedBytes, cumulativeAllocatedBytes } = baseline.usage;
  assert.equal(peakAccountedBytes, cumulativeAllocatedBytes);

  let limits = resolveLimits({
    fuel,
    memoryBytes: peakAccountedBytes,
    allocationBytes: cumulativeAllocatedBytes
  });
  assert.equal((await run(source, { limits })).ok, true);
  await failure(source, 'fuel', { limits: resolveLimits({ fuel: fuel - 1 }) });
  await failure(source, 'memory', {
    limits: resolveLimits({ memoryBytes: peakAccountedBytes - 1 })
  });
  await failure(source, 'memory', {
    limits: resolveLimits({ allocationBytes: cumulativeAllocatedBytes - 1 })
  });

  let meter = new Meter(resolveLimits({ fuel: 2, memoryBytes: 2 }), () => undefined);
  for (let [call, code] of [
    [() => meter.charge(-1), 'internal'],
    [() => meter.allocate(2 ** 53), 'internal']
  ]) {
    assert.throws(call, { code });
  }
  meter.charge(2);
  meter.allocate(2);
  assert.throws(() => meter.charge(), { code: 'fuel' });
  assert.throws(() => meter.allocate(1), { code: 'memory' });
  assert.equal(meter.fuel, 2);
  assert.equal(meter.allocated, 2);
});

test('string, object, array, binding and scope limits have exact boundaries', async () => {
  for (let [source, limit, exact, code] of [
    ['let x="a"; return x+x;', 'stringBytes', 2, 'memory'],
    ['let a=[1]; a.push(2); return a;', 'arrayLength', 2, 'memory'],
    ['let a={x:1}; a.y=2; return a;', 'objectEntries', 2, 'memory'],
    ['let x=1; {let y=2; return x+y;}', 'bindings', 3, 'memory'],
    ['{{return 0;}}', 'scopeDepth', 3, 'depth'],
    ['let f=(a,b)=>{return b;}; return f(1,2);', 'arguments', 2, 'depth']
  ]) {
    assert.equal(
      (await run(source, { limits: resolveLimits({ [limit]: exact }) })).ok,
      true,
      limit
    );
    await failure(source, code, { limits: resolveLimits({ [limit]: exact - 1 }) });
  }
});

test('repeated scopes, doubling, and expansive aliased output remain bounded', async () => {
  await failure('let s="a"; while(true){s+=s;}', 'memory', {
    limits: resolveLimits({ stringBytes: 128 })
  });
  await failure('while(true){let x=0;}', 'memory', {
    limits: resolveLimits({ allocationBytes: 2000 })
  });
  await failure('let a=[1]; for(let i=0;i<14;i++){a=[a,a];} return a;', 'output_limit', {
    limits: resolveLimits({ wireItems: 200 })
  });
});

test('failed array and object growth preserve values and limits', () => {
  let meter = new Meter(resolveLimits({ arrayLength: 1, objectEntries: 1 }), () => undefined);
  let values = new Values(meter);
  let array = values.array();
  let object = values.object();
  values.push(array, 7);
  values.set(object, 'x', 9);
  assert.throws(() => values.push(array, 2), { code: 'memory' });
  assert.throws(() => values.set(object, 'y', 2), { code: 'memory' });
  assert.equal(values.get(array, 'length', true), 1);
  assert.equal(values.get(array, 0, false), 7);
  assert.equal(values.get(object, 'x', true), 9);
  assert.equal(values.get(object, 'y', true), guestUndefined);
});

test('external suspension preserves frames, evaluation order and detached argument data', async () => {
  let requests = [];
  let result = await run(
    'let n=0; let next=()=>{n++;return n;}; let f=(v)=>{return cap.echo({v:v},next());}; let out=[]; for(let i=0;i<2;i++){out.push(f(next()));} return [out,n];',
    {
      capabilities: new Map([['cap.echo', 2]]),
      invoke: async (name, args) => {
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(name, 'cap.echo');
        requests.push(read(args));
        return bytes(requests.length);
      }
    }
  );

  assert.equal(result.ok, true, result.fault?.message);
  assert.deepEqual(read(result.output), [[1, 2], 4]);
  assert.deepEqual(requests, [
    [{ v: 1 }, 2],
    [{ v: 3 }, 4]
  ]);
  assert.equal(result.usage.externalCalls, 2);
  assert.ok(result.usage.externalBytes > 0);
});

test('external count, configured cost, byte quotas and cancellation prevent later dispatch', async () => {
  let capabilities = new Map([['send', undefined]]);
  let calls = 0;
  let invoke = async () => {
    calls++;
    return bytes(42);
  };
  let common = { capabilities, invoke };

  await failure('send(); send();', 'external_limit', {
    ...common,
    limits: resolveLimits({ externalCalls: 1 })
  });
  assert.equal(calls, 1);
  await failure('send();', 'fuel', { ...common, capabilityFuel: new Map([['send', 100000]]) });
  await failure('send(42);', 'external_limit', {
    ...common,
    limits: resolveLimits({ externalArgumentBytes: 3 })
  });
  assert.equal(calls, 1);
  assert.equal(
    await output('return send(42);', {
      ...common,
      limits: resolveLimits({
        externalArgumentBytes: 4,
        externalResponseBytes: 2,
        externalTotalBytes: 6
      })
    }),
    42
  );

  await failure('send(42);', 'external_response', {
    ...common,
    limits: resolveLimits({ externalResponseBytes: 1 })
  });
  await failure('send(42);', 'external_limit', {
    ...common,
    limits: resolveLimits({ externalTotalBytes: 5 })
  });
  assert.equal(calls, 4);

  let cancelled = false;
  await failure('send(); send();', 'cancelled', {
    capabilities,
    checkpoint: () => {
      if (cancelled) throw new ScriptFault('cancelled', 'Cancelled by test');
    },
    invoke: async () => {
      calls++;
      cancelled = true;
      return bytes(null);
    }
  });
  assert.equal(calls, 5);
});

test('cooperative slicing permits shared worker I/O while fuel burns', async () => {
  let cancelled = false;
  let cancel = setImmediate(() => {
    cancelled = true;
  });
  try {
    await failure('for(;;){}', 'cancelled', {
      checkpoint: () => {
        if (cancelled) throw new ScriptFault('cancelled', 'Cancelled by test');
      }
    });
  } finally {
    clearImmediate(cancel);
  }
});

test('transport argument wrappers do not mutate the guest graph', async () => {
  let capabilities = new Map([['send', undefined]]);
  assert.deepEqual(
    await output('let a=[]; send(a); a.push([]); return a;', {
      capabilities,
      limits: resolveLimits({ valueDepth: 2 }),
      invoke: async (_, args) => {
        assert.deepEqual(read(args), [[]]);
        return bytes(null);
      }
    }),
    [[]]
  );
});

test('rejects invalid external data and sanitizes unexpected native errors', async () => {
  let capabilities = new Map([['send', undefined]]);
  await failure('return send();', 'external_response', {
    capabilities,
    invoke: async () => encoder.encode('{"x":0,"x":1}')
  });

  let result = await failure('return send();', 'internal', {
    capabilities,
    invoke: async () => {
      throw new Error('test secret 111');
    }
  });
  assert.equal(result.fault.message, 'Interpreter failure');
});

test('interpreter rejects injected violations of the validated program contract', async () => {
  for (let [source, code] of [
    ['break;', 'internal'],
    ['let f=()=>{continue;}; f();', 'internal'],
    ['let x=2; let x=3;', 'internal'],
    ['input=0;', 'integrity'],
    ['let f=()=>{}; return f;', 'type'],
    ['let x=2; return x();', 'type'],
    ['let f=(x)=>{}; f();', 'invalid_operation'],
    ['return null.unsupported();', 'type'],
    ['return missing;', 'undefined_binding']
  ]) {
    await failure(source, code);
  }
});

test('seeded guest mutation fuzz agrees with an independent graph model', () => {
  let seed = 0x7d89bc41;
  let random = bound => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) % bound;
  };
  let depth = 4;
  let cases =
    process.env.SECURE_SCRIPTING_FUZZ_CASES === undefined
      ? 1000
      : Number(process.env.SECURE_SCRIPTING_FUZZ_CASES);
  assert.ok(Number.isSafeInteger(cases) && cases >= 1000);

  for (let trial = 0; trial < cases; trial++) {
    let labels = Array.from({ length: 5 }, (_, id) => ({ id }));
    let graph = labels.map(() => [null, null]);
    let meter = new Meter(resolveLimits({ valueDepth: depth }), () => undefined);
    let values = new Values(meter);
    let arrays = labels.map(() => {
      let array = values.array(2);
      values.push(array, null);
      values.push(array, null);
      return array;
    });

    let inspect = (index, seen) => {
      if (seen.has(index)) throw new Error('invalid_operation');

      let path = new Set(seen).add(index);
      return graph[index].map(value =>
        typeof value === 'object' && value !== null ? inspect(value.id, path) : value
      );
    };
    let height = value => (Array.isArray(value) ? 1 + Math.max(...value.map(height)) : 0);

    for (let operation = 0; operation < 12; operation++) {
      let parent = random(arrays.length);
      let slot = random(2);
      let previous = graph[parent][slot];
      let target = random(arrays.length * 2);
      let value = target < arrays.length ? labels[target] : target;
      let actual = target < arrays.length ? arrays[target] : target;
      let caseName = `seed 0x7d89bc41 trial ${trial} step ${operation}`;
      graph[parent][slot] = value;

      let code;
      try {
        let depths = arrays.map((_, index) => height(inspect(index, new Set())));
        if (Math.max(...depths) > depth) code = 'depth';
      } catch (error) {
        code = error.message;
      }

      if (code !== undefined) {
        graph[parent][slot] = previous;
        assert.throws(() => values.set(arrays[parent], slot, actual), { code }, caseName);
      } else {
        values.set(arrays[parent], slot, actual);
      }

      assert.deepEqual(
        read(values.encode(arrays[parent], 2048, 'output_limit')),
        inspect(parent, new Set()),
        caseName
      );
    }
  }
});

test('transport preflights guest expansion before the handler or final encoder', async () => {
  let capabilities = new Map([['send', undefined]]);
  await failure('send([]);', 'external_limit', {
    capabilities,
    limits: resolveLimits({ valueDepth: 1 }),
    invoke: async () => assert.fail('Overdeep transport value reached its capability')
  });

  await failure('return [1,2,3];', 'output_limit', {
    limits: resolveLimits({ outputBytes: 2 })
  });
});
