import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  capabilityFailure,
  createScripting,
  decodeData,
  encodeData,
  parse,
  serializeProgram,
  validate
} from '../dist/index.js';
import { runCore } from '../dist/engine/run-core.js';
import { resolveLimits } from '../dist/common/limits.js';

let encoder = new TextEncoder();
let input = encoder.encode('null');
let shouldNotInvoke = async () => assert.fail('Unexpected capability action');
let run = (source, options = {}) =>
  runCore(
    {
      program: encoder.encode(source),
      input,
      format: 'source',
      capabilities: [],
      ...options,
      limits: resolveLimits(options.limits)
    },
    options.invoke ?? shouldNotInvoke,
    () => {}
  );

let output = (result, expected) => {
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(JSON.parse(new TextDecoder().decode(result.output)), expected);
};

let fault = (result, code) => {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.diagnostic.code, code, JSON.stringify(result));
};

let fixtures = [
  [
    'escapes and shared mutable lexical cells',
    `
    let make = (start = 0) => {
      let value = start;
      return [(step = 1) => value += step, () => value];
    };
    let [inc, read] = make(10);
    let [other] = make();
    return [[1,2,3].map(n => inc(n)), read(), other(), inc == inc, inc == other];
  `,
    [[11, 13, 16], 16, 1, true, false]
  ],
  [
    'recursive and indirect callables',
    `
    let factorial = n => n == 0 ? 1 : n * factorial(n - 1);
    let via = null;
    let indirect = (n) => { if (n <= 0) { return 11; } return via(n - 1); };
    via = indirect;
    let object = {fn: factorial};
    return [object["fn"](5), indirect(7)];
  `,
    [120, 11]
  ],
  [
    'argument defaults, absence, rest patterns and spread',
    `
    let g = ([a = 1], {b = a} = {}, ...items) => [a,b,items];
    return [g(...[[], {}, 9, 8]), g([null], {b: null})];
  `,
    [
      [1, 1, [9, 8]],
      [null, null, []]
    ]
  ],
  [
    'optional short circuit and grouping boundaries',
    `
    let calls = 0;
    let key = () => { calls++; return "a"; };
    let n = null;
    let skipped = n?.[key()].missing(key()) ?? 7;
    let thunk = null;
    let indirect = thunk?.(key());
    let worked = {fn: (value) => value}.fn?.(6);
    let error = false;
    try { (n?.a).other; } catch { error = true; }
    return [calls, skipped, indirect == undefined, worked, error];
  `,
    [0, 7, true, 6, true]
  ],
  [
    'conditional grouping and update order',
    `
    let obj={x: 4, p: false, q: true, n: null};
    let count=0;
    let key=()=>{count++; return "x";};
    let a=obj[key()]++;
    let b=++obj[key()];
    obj[key()]*=2;
    obj[key()]/=3;
    obj[key()]%=3;
    obj.p &&= (count += 100) == 0;
    obj.q ||= (count += 100) == 0;
    obj.n ??= true ? false ? 8 : 9 : 0;
    return [a,b,obj.x,obj.p,obj.q,obj.n,count,(null ?? true) && true];
  `,
    [4, 6, 1, false, true, 9, 5, true]
  ],
  [
    'templates, destructuring assignment, computed and spread keys',
    `
    let a = 0;
    let x = 0;
    let obj = {a:1, b:null, c:3};
    ({a, ["b"]: x = 7} = obj);
    let {a: first, ...rest} = obj;
    let [one, , ...tail] = [1,2,3,4];
    let desc = \`a:\${a} \${\`b:\${x}\`}\`;
    return {...rest, ["a"]: first, a2: a, one, tail, desc};
  `,
    { b: null, c: 3, a: 1, a2: 1, one: 1, tail: [3, 4], desc: 'a:1 b:null' }
  ],
  [
    'switch controls and selector evaluated once',
    `
    let n=0;
    let result=[];
    for (let i=0; i<4; i++) {
      switch (n++) {
        case 0: continue;
        default: result.push(9);
        case 1: result.push(i); break;
        case 2: result.push(5);
        case 3: result.push(6);
      }
    }
    switch (3) { case 13: break; default: result.push(7); }
    return [n,result];
  `,
    [4, [1, 5, 6, 6, 7]]
  ],
  [
    'exception completion, rethrow identity and finally override',
    `
    let count = 0;
    let fail = (x) => { try { throw x; } finally { count++; } };
    let f = () => { try { return 1; } finally { return 2; } };
    let result = null;
    let error = new TypeError("guest", "MEMORY_LIMIT_EXCEEDED");
    try { fail(error); } catch (seen) {
      result = [seen === error, seen instanceof TypeError, seen instanceof Error, seen.code];
    } finally { count++; }
    try { [1][-6]; } catch (seen) { result.push(seen instanceof RangeError); }
    for (let i=0; i<3; i++) {
      try { if (i==1) { break; } continue; } finally { count++; }
    }
    return [result, count, f()];
  `,
    [[true, true, true, 'MEMORY_LIMIT_EXCEEDED', true], 4, 2]
  ],
  [
    'class brands, fields, accessors, inherited static and bound methods',
    `
    class Base {
      #secret;
      name;
      constructor(id,name) { this.#secret=id; this.name=name; }
      get sub() { return this.#secret; }
      get display() { return this.name; }
      set display(value) { this.name=value.trim(); }
      toData() { return {sub:this.sub, name:this.display}; }
      static demo() { return 7; }
    }
    class Derived extends Base {
      email;
      constructor(id,name,email) { super(id,name); this.email=email; }
      toData() { let read = () => super.toData(); return {...read(), email:this.email}; }
      static demo() { return super.demo()+1; }
    }
    let item = new Derived("id","Ada","ada@example.test");
    item.display="   Alice   ";
    let detached=item.toData;
    return [detached(),item instanceof Base,item instanceof Derived,Derived.demo()];
  `,
    [{ sub: 'id', name: 'Alice', email: 'ada@example.test' }, true, true, 8]
  ],
  [
    'single read, single write and single accessor receiver evaluation',
    `
    let got=0; let set=0; let key=0; let receiver=0;
    class Counter {
      value=1;
      get slot() { got++; return this.value; }
      set slot(value) { set++; this.value = value; }
    }
    let item = new Counter();
    let get=()=>{receiver++;return item;};
    let getKey=()=>{key++;return "slot";};
    let before=get()[getKey()]++;
    get()[getKey()] ??= 55;
    return [before,item.value,got,set,key,receiver];
  `,
    [1, 2, 2, 1, 2, 2]
  ],
  [
    'constructor derived default forwarding and declaration field order',
    `
    let log=[];
    class Base {
      #private = log.push(1);
      other = log.push(2);
      constructor(value) { log.push(value); }
    }
    class Derived extends Base { field=log.push(4); }
    let item=new Derived(3);
    return [log,item.field];
  `,
    [[1, 2, 3, 4], 4]
  ]
];

for (let [description, source, expected] of fixtures) {
  test(description, async () => {
    let result = parse(source);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.program.version, 1);
    let wire = serializeProgram(result.program);
    assert.equal(validate(wire).ok, true, JSON.stringify(validate(wire)));

    output(await run(source), expected);
    output(
      await runCore(
        { program: wire, input, format: 'ast', capabilities: [], limits: resolveLimits() },
        shouldNotInvoke,
        () => {}
      ),
      expected
    );
  });
}

test('rejects malformed or forged class, expression, and control records', () => {
  for (let [source, mutate] of [
    ['class X { x; }', node => (node.members[0].static = true)],
    ['class X { get x() { return 1; } }', node => (node.members[0].params = [false])],
    ['return null?.x;', node => (node.value.expression.optional = false)],
    ['return null?.x;', node => (node.value = node.value.expression)],
    ['return 2;', node => (node.value = { ...node.value, kind: 'spread' })],
    ['try {} catch {}', node => (node.catcher = null)],
    ['switch (1) { default: case 2: }', node => (node.cases[1].test = null)],
    [
      'let f=(...x)=>x;',
      node =>
        (node.value.params[0].defaultValue = {
          kind: 'literal',
          value: 1,
          span: node.value.params[0].target.span
        })
    ],
    ['return `x`;', node => (node.value.parts = [])]
  ]) {
    let parsed = parse(source);
    assert.equal(parsed.ok, true, source);
    mutate(parsed.program.statements[0]);
    assert.equal(validate(serializeProgram(parsed.program)).ok, false, source);
  }

  let literalReturn = {
    version: 1,
    sourceLength: 9,
    statements: [
      {
        kind: 'return',
        value: { kind: 'literal', value: 1, span: { start: 7, end: 8 } },
        span: { start: 0, end: 9 }
      }
    ]
  };
  assert.equal(validate(serializeProgram(literalReturn)).ok, true);
});

test('rejects invalid class, nullish, switch, and optional syntax before guest execution', async () => {
  for (let source of [
    'return true ?? false && true;',
    'return true || false ?? true;',
    'return true && false ?? true;',
    'let n=null; n?.value=3;',
    'let n=null; n?.value++;',
    'try {}',
    'switch (1) { default: default: }',
    'class A { #x() {} }',
    'class A { static get x(){} }'
  ]) {
    fault(await run(source), 'syntax');
  }

  for (let source of [
    'class A { constructor(){ return 1; } }',
    'class A { get x(a){} }',
    'class A { set x(...args){} }',
    'class A { x; } class B extends A { x; }',
    'class A { x(){} } class B extends A { get x(){} }',
    'class A { #x; } class B extends A { test(){ return this.#x; } }',
    'class A { constructor(){ super(); } }',
    'class A {} class B extends A { m(){ super(); } }',
    'switch (1) { default: continue; }',
    'return this;'
  ]) {
    fault(await run(source), 'semantic');
  }
});

test('declarations in skipped switch clauses shadow outer bindings as validation assumed', async () => {
  for (let [source, code] of [
    [
      'let x = 1; switch (2) { case 1: let x = 5; break; case 2: x = 9; } return x;',
      'integrity'
    ],
    [
      'const x = 1; switch (2) { case 1: let x = 5; break; case 2: return x; }',
      'module_reference'
    ],
    [
      'let f = () => 1; switch (2) { case 1: let f = () => 2; default: return f(); }',
      'module_reference'
    ],
    [
      'class A {} switch (2) { case 1: class A {} break; case 2: return new A(); }',
      'module_reference'
    ],
    [
      'let a = 1; switch (2) { case 1: const { a, b: [c] } = { b: [0] }; case 2: return [a, c]; }',
      'module_reference'
    ],
    [
      'let y = 1; switch (2) { case 1: let y = 2; break; case 2: { let read = () => y; return read(); } }',
      'module_reference'
    ]
  ]) {
    fault(await run(source), code);
  }

  output(
    await run(`
      let x = 1;
      let caught = "none";
      switch (2) {
        case 1: let x = 5; break;
        case 2: try { x; } catch (error) { caught = error.code; }
      }
      switch (1) { case 1: let x = 7; case 2: x = x + 1; }
      return [x, caught];
    `),
    [1, 'MODULE_REFERENCE']
  );
});

test('construction rejects missing/double super, unready member dispatch, and instance/closure escape', async () => {
  for (let source of [
    'class A {} class B extends A {constructor(){}} return new B();',
    'class A {} class B extends A {constructor(){ super(); super(); }} return new B();',
    'class A { x; } class B extends A {constructor(){ this.x=1; super(); }} return new B();',
    'let outer=null; class A {constructor(){ outer=this; }} return new A();',
    'let outer={}; class A {constructor(){ outer.fn=()=>this; }} return new A();',
    'class A {constructor(){ [this]; }} return new A();',
    'class A {constructor(){ this.m(); } m(){} } return new A();'
  ]) {
    fault(await run(source), 'integrity');
  }

  let result = await run('class A { field; } let item=new A(); item.field=item; return 0;');
  fault(result, 'invalid_operation');
});

test('resource limits and fatal finally bypass apply across frames', async () => {
  let capabilities = [{ name: 'effect', arity: 0 }];
  let invocations = 0;
  let invoke = async () => {
    invocations++;
    return input;
  };
  for (let [body, limits, code] of [
    ['while(true) {}', { fuel: 700 }, 'fuel'],
    ['let f=()=>f(); f();', { callDepth: 3 }, 'depth'],
    ['let f=()=>1; let g=()=>2;', { closures: 1 }, 'memory'],
    ['try { try {} finally {} } finally {}', { exceptionDepth: 2 }, 'depth'],
    ['throw new Error("this is long");', { errorBytes: 8 }, 'memory']
  ]) {
    fault(
      await run(`try { ${body} } catch { effect(); } finally { effect(); }`, {
        limits,
        capabilities,
        invoke
      }),
      code
    );
  }
  assert.equal(invocations, 0);
});

test('only plain data crosses output and external boundaries', async () => {
  for (let value of [
    '() => 3',
    'new Map()',
    'new Set()',
    'new Date(0)',
    'new Error()',
    '/a/',
    'new A()'
  ]) {
    fault(await run(`class A {} return [${value}];`), 'type');
    let invoked = false;
    fault(
      await run(`class A {} try { send(${value}); } catch { return 1; }`, {
        capabilities: [{ name: 'send', arity: 1 }],
        invoke: async () => {
          invoked = true;
          return input;
        }
      }),
      'integrity'
    );
    assert.equal(invoked, false);
  }
});

let identity = { executionId: 'extension', tenantId: 'tenant', principalId: 'principal' };
let docker = process.env.SECURE_SCRIPT_WORKER_IMAGE;
let integrationModes = [
  ['development', { mode: 'development' }],
  ...(docker ? [['docker', { mode: 'docker', image: docker }]] : [])
];

for (let [mode, isolation] of integrationModes) {
  test(`mixed extension features through ${mode} IPC`, async t => {
    let audit = [];
    let calls = [];
    let engine = createScripting({
      isolation,
      audit: event => audit.push(event),
      capabilities: [
        {
          name: 'mcpServer.callTool',
          args: ['string', { type: 'object', fields: {} }],
          result: 'json',
          maxCalls: 5,
          timeoutMs: 1000,
          ordinaryErrors: { NO_IDENTITY: 'Identity missing' },
          authorize: ([tool], context) =>
            context.principalId === identity.principalId &&
            ['whoami', 'profile'].includes(tool),
          handle: async ([tool]) => {
            calls.push(tool);
            return tool === 'whoami'
              ? capabilityFailure('NO_IDENTITY')
              : { data: { id: '42', name: ' Ada ', email: 'ADA@example.test' } };
          }
        }
      ]
    });
    t.after(() => engine.close());
    let source = `
      let factory=(start)=>()=>{try{return mcpServer.callTool("whoami",{}).data;}catch(error){
        if(error instanceof ExternalError && error.code=="NO_IDENTITY"){start++;return mcpServer.callTool("profile",{}).data;}
        throw error;
      }};
      class A { getter; constructor(fn){this.getter=fn;} get profile(){return this.getter();} }
      class B extends A { get profile(){return super.profile;} }
      let getProfile=factory(0); let item=new B(getProfile);
      let {id,name,email}=item.profile;
      let normalized=[name].map(value=>value.trim().toLowerCase());
      return {id,name:normalized[0],verified:/@example\\.test$/i.test(email),description:\`User \${id}\`};
    `;
    let result = await engine.execute({
      identity,
      program: { source },
      capabilities: ['mcpServer.callTool']
    });
    output(result, { id: '42', name: 'ada', verified: true, description: 'User 42' });
    assert.deepEqual(calls, ['whoami', 'profile']);
    assert.equal(result.metrics.externalCalls, 2);
    assert.equal(result.metrics.regexSearches, 1);
    assert.ok(result.metrics.guestCalls >= 5);
    assert.ok(audit.every(item => item.principalId === identity.principalId));
    assert.doesNotMatch(JSON.stringify(audit), /NO_IDENTITY|ada@example/iu);

    for (let script of [
      'try { mcpServer.callTool("private",{}); } catch { return 1; } finally { return 2; }',
      'class A { get names(){ return mcpServer.callTool("private",{}); } } let a=new A(); try { return a.names; } finally { return 0; }',
      'let f=(v)=>mcpServer.callTool("private",{}); try {[1].sort(f); [1].map(f); } catch {return null;}'
    ]) {
      fault(
        await engine.execute({
          identity,
          program: { source: script },
          capabilities: ['mcpServer.callTool']
        }),
        'permission'
      );
    }
    assert.deepEqual(calls, ['whoami', 'profile']);
  });
}

test('a late declared error cannot resume a suspended inherited getter', async t => {
  let finish;
  let started;
  let reached = new Promise(resolve => {
    started = resolve;
  });
  let controller = new AbortController();
  let calls = [];
  let engine = createScripting({
    isolation: { mode: 'development' },
    capabilities: [
      {
        name: 'tool',
        args: ['string'],
        result: 'json',
        maxCalls: 4,
        timeoutMs: 1000,
        authorize: () => true,
        ordinaryErrors: { LATE: 'Late ordinary result' },
        handle: ([name]) => {
          calls.push(name);
          if (name === 'wait')
            return new Promise(resolve => {
              finish = resolve;
              started();
            });
          return 1;
        }
      }
    ]
  });
  t.after(() => engine.close());
  let source =
    'class A { get x(){ return tool("wait"); } } class B extends A {} let b=new B(); try{return b.x;}catch{tool("catch");}finally{tool("finally");}';
  let pending = engine.execute({
    identity,
    program: { source },
    capabilities: ['tool'],
    signal: controller.signal
  });
  await reached;
  controller.abort();
  fault(await pending, 'cancelled');
  finish(capabilityFailure('LATE'));
  output(
    await engine.execute({
      identity,
      program: { source: 'return input;' },
      input: encodeData(4)
    }),
    4
  );
  assert.deepEqual(calls, ['wait']);
});

test('undeclared host failure and malformed capability contract always terminate', async t => {
  let effects = 0;
  let engine = createScripting({
    isolation: { mode: 'development' },
    capabilities: [
      {
        name: 'tool',
        args: ['string'],
        result: 'number',
        maxCalls: 3,
        timeoutMs: 1000,
        authorize: () => true,
        handle: ([name]) => {
          if (name === 'undeclared') return capabilityFailure('UNDECLARED');
          if (name === 'native') throw new Error('test secret');
          if (name === 'malformed') return 'bad';
          effects++;
          return 1;
        }
      }
    ]
  });
  t.after(() => engine.close());

  for (let [kind, code] of [
    ['undeclared', 'external_response'],
    ['native', 'external_failure'],
    ['malformed', 'external_response']
  ]) {
    let result = await engine.execute({
      identity,
      capabilities: ['tool'],
      program: {
        source: `try {tool("${kind}");}catch{tool("catch");}finally{tool("finally");}`
      }
    });
    fault(result, code);
    assert.doesNotMatch(result.diagnostic.message, /test secret/u);
  }
  assert.equal(effects, 0);
});

test('regex and callback exhaustion skips guest finally and later callbacks', async () => {
  let effects = 0;
  let source = `
    try {
      [1,2,3].map(x=>{
        try { return /a/.test("aaa"); }
        finally { if(x!=1){ effect(); } }
      });
    } catch { effect(); } finally { effect(); }
  `;
  let result = await run(source, {
    limits: { regexOperations: 1 },
    capabilities: [{ name: 'effect', arity: 0 }],
    invoke: async () => {
      effects++;
      return input;
    }
  });

  fault(result, 'fuel');
  assert.equal(effects, 0);
  assert.equal(result.metrics.regexSearches, 1);
});

test('constructor errors keep partial receivers inaccessible and run ordinary finally once', async () => {
  let source = `
    let trace=[];
    let error = new Error("failed");
    class A { #data=5; constructor(){
      try { let closure=()=>this.#data; closure(); throw error; }
      finally { trace.push(1); }
    }}
    let saved=null;
    try{saved=new A();}catch(e){trace.push(e===error);}
    return [saved,trace];
  `;
  output(await run(source), [null, [1, true]]);
});

test('mutation plus replacement plus throw preserves earlier side effects and stops traversal', async () => {
  let source = `
    let a=[1,2,3];
    let trace=[];
    try {
      a.map(x=>{
        a.push(9);
        let s="aabb".replaceAll(/a/g,"XYZ");
        trace.push(s);
        throw "stop";
      });
    } catch(e) { trace.push(e); }
    return [a,trace];
  `;
  output(await run(source), [
    [1, 2, 3, 9],
    ['XYZXYZbb', 'stop']
  ]);
});

test('closures retained in their initializing owner can run once the receiver is ready', async () => {
  let source = `
    class C {
      #n = 0;
      increment;
      constructor(){ this.increment = () => ++this.#n; }
    }
    let a=new C(); let b=new C(); let step=a.increment;
    return [step(),b.increment(),a.increment(),step()];
  `;
  output(await run(source), [1, 1, 2, 3]);
  fault(
    await run('class C {} class D extends C {} return new D() instanceof C;', {
      limits: { callDepth: 1 }
    }),
    'depth'
  );
});

test('externally declared errors are bounded before guest catch or finally', async t => {
  let effects = 0;
  let engine = createScripting({
    isolation: { mode: 'development' },
    capabilities: [
      {
        name: 'tool',
        args: ['string'],
        result: 'number',
        maxCalls: 3,
        timeoutMs: 1000,
        authorize: () => true,
        ordinaryErrors: { DECLARED: 'Public diagnostic' },
        handle: ([name]) => {
          if (name === 'error') return capabilityFailure('DECLARED');
          effects++;
          return 1;
        }
      }
    ]
  });
  t.after(() => engine.close());
  let program = { source: 'try { tool("error"); } finally { tool("effect"); }' };
  fault(
    await engine.execute({
      identity,
      program,
      limits: { errorBytes: 8 },
      capabilities: ['tool']
    }),
    'memory'
  );
  fault(
    await engine.execute({
      identity,
      program,
      limits: { externalResponseBytes: 8 },
      capabilities: ['tool']
    }),
    'external_limit'
  );
  assert.equal(effects, 0);
});

test('nested descriptors and ready receivers cannot smuggle an unfinished lexical instance', async () => {
  for (let escape of [
    'outer = new Inner();',
    'outer = new Inner().reveal;',
    'outer = Inner;'
  ]) {
    let source = `
      let outer=null;
      class Outer { constructor(){
        let captured=this;
        class Inner { reveal(){return captured;} }
        ${escape}
        throw "abort";
      }}
      try{new Outer();}catch{return outer;}
    `;
    fault(await run(source), 'integrity');
  }

  output(
    await run(`
    class Outer {
      item;
      number=7;
      constructor(){
        let self=this;
        class Inner { read(){return self.number;} }
        this.item=new Inner();
      }
    }
    let instance=new Outer();
    return instance.item.read();
  `),
    7
  );
});

test('trusted capability abort listeners cannot re-enter scripting', async t => {
  let reentry;
  let entered;
  let ready = new Promise(resolve => {
    entered = resolve;
  });
  let attempted = new Promise(resolve => {
    reentry = resolve;
  });
  let controller = new AbortController();
  let engine = createScripting({
    isolation: { mode: 'development' },
    capabilities: [
      {
        name: 'tool',
        args: [],
        result: 'json',
        maxCalls: 1,
        timeoutMs: 1000,
        authorize: () => true,
        handle: (_, context) =>
          new Promise(resolve => {
            context.signal.addEventListener(
              'abort',
              () => {
                reentry(engine.execute({ identity, program: { source: 'return 1;' } }));
                resolve(null);
              },
              { once: true }
            );
            entered();
          })
      }
    ]
  });
  t.after(() => engine.close());
  let pending = engine.execute({
    identity,
    program: { source: 'return tool();' },
    capabilities: ['tool'],
    signal: controller.signal
  });
  await ready;
  controller.abort();
  fault(await pending, 'cancelled');
  fault(await attempted, 'permission');
  output(await engine.execute({ identity, program: { source: 'return 3;' } }), 3);
});
