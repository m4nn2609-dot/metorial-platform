import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runCore } from '../dist/engine/run-core.js';
import { parse, serializeProgram, validate } from '../dist/language.js';
import { validExternalError } from '../dist/capabilities/failures.js';
import { StandardLibrary } from '../dist/stdlib/library.js';
import { Meter } from '../dist/runtime/values/meter.js';
import { Values } from '../dist/runtime/values/values.js';
import { resolveLimits } from '../dist/common/limits.js';
import { readControl, control } from '../dist/isolation/protocol/control.js';
import { receive, ProtocolError } from '../dist/isolation/protocol/frames.js';

let count = Number(process.env.SECURE_SCRIPTING_FUZZ_CASES ?? 1000);
let encoder = new TextEncoder();
let input = encoder.encode('null');
let seed = 0xce5633b4;

let random = max => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) % max;
};

test(
  'seeded generated closures, class dispatch, switch and completions agree with a counter model',
  { timeout: 60000 },
  async () => {
    for (let iteration = 0; iteration < count; iteration++) {
      let start = random(10);
      let initial = random(3);
      let input = Array.from({ length: 1 + random(5) }, () => random(10));
      let hard = random(5);
      let source = `
      let factory=(n)=>()=>++n;
      class A {
        #count = ${start};
        next;
        constructor(fn){ this.next=fn; }
        get current(){return this.#count;}
        set current(value){this.#count=value;}
      }
      class B extends A {
        get current(){return super.current;}
        set current(value){super.current=value;}
      }
      let get=factory(${initial});
      let d=new B(get);
      let result=[${input.join(',')}].map(x=>{
        try{
          switch(x % 5){
            case ${hard}: throw x;
            default: d.current+=x;
          }
          return d.current;
        }catch(e){return -e;}
        finally{d.current+=get();}
      });
      return [result,d.current];
    `;

      let ast = parse(source);
      assert.equal(ast.ok, true, `trial ${iteration} seed ${seed}`);
      let program = serializeProgram(ast.program);
      let response = await runCore(
        {
          program,
          input: encoder.encode('null'),
          format: 'ast',
          capabilities: [],
          limits: resolveLimits()
        },
        async () => assert.fail('Unexpected capability'),
        () => {}
      );

      let current = start;
      let changes = input.map((x, index) => {
        let output;
        if (x % 5 === hard) output = -x || 0;
        else {
          current += x;
          output = current;
        }
        current += initial + index + 1;
        return output;
      });
      assert.equal(
        response.ok,
        true,
        `trial ${iteration} seed ${seed} ${JSON.stringify(response)}`
      );
      assert.deepEqual(
        JSON.parse(new TextDecoder().decode(response.output)),
        [changes, current],
        `trial ${iteration} seed ${seed}`
      );
    }
  }
);

test(
  'seeded malformed class descriptors, scopes and completion records fail closed',
  { timeout: 30000 },
  () => {
    let original = parse(
      'class A { #x; get x(){ return this.#x; } } let f = (...r) => { try { return [r?.length]; } finally {} }; return f(1);'
    );
    assert.equal(original.ok, true);
    for (let i = 0; i < count; i++) {
      let ast = structuredClone(original.program);
      let [klass, binding, ret] = ast.statements;
      let target = random(9);
      switch (target) {
        case 0:
          klass.members[0].private = random(99) + 1;
          break;
        case 1:
          klass.members[1].static = true;
          break;
        case 2:
          klass.members[1].body.statements[0].value.property = 'not_branded';
          break;
        case 3:
          binding.value.params[0].rest = null;
          break;
        case 4:
          binding.value.body.statements[0].catcher = { name: 'input', body: 4 };
          break;
        case 5:
          binding.value.body.statements[0].finalizer = null;
          break;
        case 6:
          ret.value.callee.name = 'not_granted';
          break;
        case 7:
          ret.value.args[0].kind = 'spread';
          break;
        case 8:
          ast.version = 4 + random(80);
          break;
      }
      let result = validate(serializeProgram(ast));
      assert.equal(result.ok, false, `trial ${i} seed ${seed}, variant ${target}`);
      assert.ok(
        ['representation', 'permission', 'semantic'].includes(result.diagnostic.code),
        JSON.stringify(result)
      );
    }
  }
);

test(
  'seeded IPC controls and framed inputs are round-trippable or rejected without resumption',
  { timeout: 30000 },
  () => {
    for (let i = 0; i < count; i++) {
      let sample = {
        ordinary: true,
        code: 'FAILED_' + random(20),
        message: 'mock_' + random(55)
      };
      let canonical = control(sample);
      assert.deepEqual({ ...readControl(canonical) }, sample);
      assert.equal(validExternalError(sample.code, sample.message), true);
      assert.equal(validExternalError(sample.code.toLowerCase(), sample.message), false);
      assert.equal(validExternalError(sample.code, sample.message + '\u0000'), false);
      let forged = encoder.encode(
        `{"ordinary":true,"code":"${sample.code}","code":"X","message":"${sample.message}"}`
      );
      assert.throws(() => readControl(forged), ProtocolError);

      let body = Buffer.alloc(13 + random(28));
      body.writeUInt32BE(body.length - 4, 0);
      body.writeUInt8(1 + random(7), 4);
      body.writeUInt32BE(random(32), 5);
      body.writeUInt32BE(random(32), 9);
      if (i % 3 === 0) body.writeUInt32BE(0x40000000, 0);
      let output = [];
      let reader = receive(frame => output.push(frame));
      let piece = 1 + random(body.length);
      if (i % 3 === 0) {
        assert.throws(() => {
          reader(body.subarray(0, piece));
          reader(body.subarray(piece));
        }, ProtocolError);
        assert.equal(output.length, 0);
      } else {
        reader(body.subarray(0, piece));
        reader(body.subarray(piece));
        assert.equal(output.length, 1);
        assert.equal(output[0].body.byteLength, body.length - 13);
      }
    }
  }
);

test(
  'seeded collection algorithms agree with independent dense-array operations',
  { timeout: 30000 },
  async () => {
    for (let trial = 0; trial < count; trial++) {
      let initial = Array.from({ length: random(10) }, () => random(19) - 9);
      let insert = Array.from({ length: random(5) }, () => random(19) - 9);
      let start = random(21) - 10;
      let consumed = random(13);
      let expected = initial.slice();
      let removed = expected.splice(start, consumed, ...insert);
      let meter = new Meter(resolveLimits(), () => {});
      let values = new Values(meter);
      let library = new StandardLibrary(values, async () =>
        assert.fail('Unexpected callback')
      );
      let array = values.array(initial.length);
      for (let value of initial) values.push(array, value);
      let actual = await library.memberCall(array, 'splice', [start, consumed, ...insert]);
      assert.deepEqual(actual.items, removed, `trial ${trial} seed ${seed}`);
      assert.deepEqual(array.items, expected, `trial ${trial} seed ${seed}`);
      await library.memberCall(array, 'sort', []);
      assert.deepEqual(
        array.items,
        expected.sort((a, b) => a - b),
        `trial ${trial} seed ${seed}`
      );
    }
  }
);

test(
  'seeded exception completion replacement agrees with a separate control model',
  { timeout: 60000 },
  async () => {
    let statements = ['return 5;', 'throw 9;', ''];
    for (let trial = 0; trial < count; trial++) {
      let body = random(3);
      let through = random(3);
      let presentCatch = random(2);
      let middle = presentCatch ? 'catch(e){return e+10;}' : '';
      let source = `
      let f=()=>{try{${statements[body]}}${middle}finally{${statements[through]}} return 3; };
      try{ return f(); } catch(e){ return e+20; }
    `;
      let result = await runCore(
        {
          program: encoder.encode(source),
          input,
          format: 'source',
          capabilities: [],
          limits: resolveLimits()
        },
        async () => assert.fail('Unexpected capability'),
        () => {}
      );
      let expected =
        through === 0
          ? 5
          : through === 1
            ? 29
            : body === 0
              ? 5
              : body === 1
                ? presentCatch
                  ? 19
                  : 29
                : 3;
      assert.equal(result.ok, true, `trial ${trial} seed ${seed} ${JSON.stringify(result)}`);
      assert.equal(
        JSON.parse(new TextDecoder().decode(result.output)),
        expected,
        `trial ${trial} seed ${seed}`
      );
    }
  }
);
