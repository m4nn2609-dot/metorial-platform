import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runCore } from '../dist/engine/run-core.js';
import { resolveLimits } from '../dist/common/limits.js';
import { isCapabilityName } from '../dist/language/api.js';

let encoder = new TextEncoder();
let run = (source, limits) =>
  runCore(
    {
      program: encoder.encode(source),
      input: encoder.encode('null'),
      format: 'source',
      capabilities: [],
      limits: resolveLimits(limits)
    },
    async () => assert.fail('Unexpected capability'),
    () => {}
  );

let expect = async (source, value, limits) => {
  let result = await run(source, limits);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(JSON.parse(new TextDecoder().decode(result.output)), value);
};

let reject = async (source, code, limits) => {
  let result = await run(source, limits);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.diagnostic.code, code, JSON.stringify(result));
};

test('array APIs operate on dense owned storage and use independent snapshots', async () => {
  await expect(
    `
    let empty=[];
    let a=[1,2,3];
    let last=a.pop(); let first=a.shift(); let n=a.unshift(-1,0); let grown=a.push(3,4);
    let slice=a.slice(1,-1); let gone=a.splice(1,2,7,8,9);
    a.reverse(); let joined=a.join("/");
    let concat=a.concat([11], [12,13]);
    return [empty.pop() == undefined,empty.shift() == undefined,empty.at(0) == undefined,last,first,n,grown,slice,gone,a,joined,concat,a.includes(8),a.indexOf(3),a.at(-1)];
  `,
    [
      true,
      true,
      true,
      3,
      1,
      3,
      5,
      [0, 2, 3],
      [0, 2],
      [4, 3, 9, 8, 7, -1],
      '4/3/9/8/7/-1',
      [4, 3, 9, 8, 7, -1, 11, 12, 13],
      true,
      1,
      -1
    ]
  );
  await expect(
    `
    let a=[1,2,3,4]; let trace=[];
    let mapped=a.map(x=>{ if(x==1){a.push(9);} return x*x; });
    let matched=a.filter(x=>x%2==0);
    let found=a.find(x=>x>=3); let index=a.findIndex(x=>x==9);
    let some=a.some(x=>x==7); let every=a.every(x=>x>0);
    let sum=a.reduce((n,x)=>n+x,0);
    a.forEach(x=>{trace.push(x);});
    let none=[].find(x=>true);
    return [mapped,matched,found,index,some,every,sum,trace,none == undefined,[].reduce((n,x)=>n+x,6),[9].reduce((n,x)=>n+x)];
  `,
    [[1, 4, 9, 16], [2, 4], 3, 4, false, true, 19, [1, 2, 3, 4, 9], true, 6, 9]
  );
  await reject('return [].reduce((a,b)=>a+b);', 'invalid_operation');
  await reject('return [1].filter(x=>1);', 'type');
  await reject('let a=[]; a.push(1,2,3); return a;', 'memory', { arrayLength: 2 });
});

test('stable sort is atomic with respect to its own writes on callback failure or mutation', async () => {
  await expect(
    `
    let a=[{n:2,x:"first"},{n:1,x:"lower"},{n:2,x:"second"}];
    a.sort((left,right)=>left.n-right.n);
    let b=[3,2,1];
    try { b.sort((left,right)=>{throw 1;}); } catch {}
    let c=[3,2,1];
    try { c.sort((left,right)=>{c[0]=4;return left-right;}); } catch {}
    return [a.map(x=>x.x),b,c,[3,1,2].sort(),["b","a"].sort()];
  `,
    [
      ['lower', 'first', 'second'],
      [3, 2, 1],
      [4, 2, 1],
      [1, 2, 3],
      ['a', 'b']
    ]
  );
});

test('string APIs distinguish UTF-16 indices, scalar slicing and deterministic transformations', async () => {
  await expect(
    `
    let t="A🙂bc";
    let search="abcab";
    return [t.length,t.at(1),t.at(-1),t.at(30) == undefined,t.charAt(1),t.charAt(30),t.slice(1,3),t.substring(5,3),
      search.indexOf("ab",1),search.lastIndexOf("ab"),search.includes("c"),search.startsWith("b",1),search.endsWith("bc",3),
      " a ".trim()," a ".trimStart()," a ".trimEnd(),"Straße".toUpperCase(),"ΟΣ".toLowerCase(),
      "ab".repeat(3),"a".padStart(4,"-"),"a".padEnd(4,"xy"),"🙂a".split(""),"a::b::".split("::"),
      "abcabc".replace("ab","X"),"abcabc".replaceAll("ab","X"),"🙂".replaceAll("","|")];
  `,
    [
      5,
      '🙂',
      'c',
      true,
      '🙂',
      '',
      '🙂',
      'bc',
      3,
      3,
      true,
      true,
      true,
      'a',
      'a ',
      ' a',
      'STRASSE',
      'ος',
      'ababab',
      '---a',
      'axyx',
      ['🙂', 'a'],
      ['a', 'b', ''],
      'Xcabc',
      'XcXc',
      '|🙂|'
    ]
  );
  await reject('return "🙂".slice(0,1);', 'invalid_operation');
  await reject('try{return "x".repeat(50);}catch{return 1;}', 'memory', { stringBytes: 32 });
  await reject('return "x".repeat(-1);', 'invalid_operation');
  await reject('return "x".padEnd(2,"🙂");', 'invalid_operation');
  await reject('return "xx".repeat(9007199254740991);', 'memory');
});

test('Objects, Maps and Sets use explicit, deterministic operations and never serialize opaque state', async () => {
  await expect(
    `
    let dict=Object.fromEntries([["__proto__",1],["constructor",2],["x",3],["x",4]]);
    let m=new Map([[null,1],["a",null]]);
    let keys=m.keys();let old=m.get(null);m.set(null,2);m.set("b",4);
    let exists=m.has("a");let miss=m.get("missing");
    let values=m.values();let entries=m.entries();let deleted=m.delete("b");
    let size=m.size; m.clear();
    let s=new Set(["a",1,"a",null]);s.add(false);
    let setInitial=s.values();let has=s.has("a");let did=s.delete(1);let not=s.delete(2);
    let setAfter=s.values();let setSize=s.size;s.clear();
    return [Object.keys(dict),Object.values(dict),Object.entries(dict),Object.hasOwn(dict,"__proto__"),
      keys,old,exists,miss == undefined,values,entries,deleted,size,m.size,setInitial,has,did,not,setAfter,setSize,s.size];
  `,
    [
      ['__proto__', 'constructor', 'x'],
      [1, 2, 4],
      [
        ['__proto__', 1],
        ['constructor', 2],
        ['x', 4]
      ],
      true,
      [null, 'a'],
      1,
      true,
      true,
      [2, null, 4],
      [
        [null, 2],
        ['a', null],
        ['b', 4]
      ],
      true,
      2,
      0,
      ['a', 1, null, false],
      true,
      true,
      false,
      ['a', null, false],
      3,
      0
    ]
  );
  await reject('let m=new Map();let a=[m];m.set(1,a);return 1;', 'invalid_operation');
  await reject('return new Set([[]]);', 'type');
  await reject('class A { get x(){throw 1;} } return Object.keys(new A());', 'type');
  await reject('return new Map([[1,2],[2,3]]).set(3,4).size;', 'memory', { arrayLength: 2 });
});

test('numeric, conversion and UTC date APIs are closed and finite', async () => {
  await expect(
    `
    let d=new Date("2024-02-29T01:02:03Z");let e=d.addMilliseconds(1001);
    return [Math.abs(-5),Math.min(3,2,1),Math.max(3,4,1),Math.round(1.7),Math.floor(1.7),Math.ceil(1.7),Math.trunc(-1.7),
      Math.sqrt(9),Math.pow(2,8),Math.sign(-5),Math.PI>3,Number.isFinite(1),Number.isFinite("1"),
      Number.isInteger(1.7),Number.isSafeInteger(9007199254740992),Number.parseInt(" -ff ",16),Number.parseFloat(" .2e2 "),
      Number(true),Number(null),Number("-0"),String(false),String(null),Boolean(1),Boolean(""),Boolean(null),
      e.toISOString(),new Date(0).timestamp(),e.timestamp()-d.timestamp()];
  `,
    [
      5,
      1,
      4,
      2,
      1,
      2,
      -1,
      3,
      256,
      -1,
      true,
      true,
      false,
      false,
      false,
      -255,
      20,
      1,
      0,
      0,
      'false',
      'null',
      true,
      false,
      false,
      '2024-02-29T01:02:04.001Z',
      0,
      1001
    ]
  );
  for (let source of [
    'return Math.sqrt(-1);',
    'return Math.pow(10,1000);',
    'return Number.parseInt("2",2);',
    'return Number.parseFloat("1junk");',
    'return new Date("2024-02-30T00:00:00Z");',
    'return new Date("2024-02-29T00:00:00+00:00");',
    'return new Date(9007199254740991);'
  ]) {
    await reject(source, 'invalid_operation');
  }
  await reject('return new Date();', 'invalid_operation');
  await reject('return Math.random();', 'permission');
});

test('encoding and JSON operations validate sizes, alphabets, Unicode, duplicate keys and unsupported data', async () => {
  await expect(
    `
    let bytes=Encoding.utf8Encode("hé🙂");
    let data=JSON.parse("{\\"__proto__\\":7,\\"z\\":[1]}");
    return [Encoding.utf8Decode(bytes),Encoding.base64Decode(Encoding.base64Encode(bytes)),
      Encoding.hexDecode(Encoding.hexEncode(bytes)),Encoding.urlDecode(Encoding.urlEncode(" ?🙂#")),
      data.__proto__,JSON.stringify(data),Encoding.base64Encode([255]),Encoding.hexEncode([0,255])];
  `,
    [
      'hé🙂',
      [104, 195, 169, 240, 159, 153, 130],
      [104, 195, 169, 240, 159, 153, 130],
      ' ?🙂#',
      7,
      '{"__proto__":7,"z":[1]}',
      '/w==',
      '00ff'
    ]
  );
  await expect(
    `try { JSON.parse("{\\"a\\":1,\\"\\\\u0061\\":2}"); } catch (e) { return e instanceof SyntaxError; }`,
    true
  );
  await expect(
    'try {JSON.stringify(new Map());}catch(e){return e instanceof TypeError;}',
    true
  );
  await reject('try {JSON.stringify([1,2,3]);}catch{return 0;}', 'output_limit', {
    outputBytes: 5
  });
  await reject('return Encoding.utf8Decode([255]);', 'invalid_operation');
  await reject('return Encoding.hexDecode("xyz");', 'invalid_operation');
  await reject('return Encoding.base64Decode("aa==");', 'invalid_operation');
  await reject('return Encoding.urlDecode("%E2%XX");', 'invalid_operation');
  await reject('return Encoding.hexEncode([256]);', 'invalid_operation');
});

test('empty traversal validates callable contracts and same-array sort re-entry terminates', async () => {
  await reject('return [].map(7);', 'type');
  await reject('return [].sort(null);', 'type');
  await expect(
    `let a=[3,2,1]; let f=(x,y)=>{a.sort(f);return x-y;}; try{a.sort(f);}catch(e){return [e.code,a];}`,
    ['INVALID_OPERATION', [3, 2, 1]]
  );
  await reject('return [1,2].map(x=>x);', 'fuel', { callbackCalls: 1 });
});

test('atob and btoa handle Latin-1, standard Base64 and forgiving decoding', async () => {
  await expect(
    `return [btoa(""), btoa("f"), btoa("fo"), btoa("foo"), btoa("foobar"), btoa("éûÿ"),
      atob(""), atob(" \\t\\n\\f\\r"), atob("Zg"), atob("Zm8"), atob("Zm9v"),
      atob(" Z m\\t9\\nv\\fY\\rmFy "), atob(" Z g = = "), atob("Zh=="), atob("Zm9="),
      atob("6fv/"), atob("AA==")];`,
    [
      '',
      'Zg==',
      'Zm8=',
      'Zm9v',
      'Zm9vYmFy',
      '6fv/',
      '',
      '',
      'f',
      'fo',
      'foo',
      'foobar',
      'f',
      'f',
      'fo',
      'éûÿ',
      '\0'
    ]
  );

  let bytes = Uint8Array.from({ length: 256 }, (_, index) => index);
  let binary = String.fromCharCode(...bytes);
  let literal = JSON.stringify(binary);
  await expect(`return [btoa(${literal}), atob(btoa(${literal}))];`, [
    Buffer.from(bytes).toString('base64'),
    binary
  ]);
});

test('atob and btoa reject malformed input and guest coercion', async () => {
  for (let input of [
    'A',
    'Zg=',
    'Zg===',
    'Z=g=',
    'AAAA==',
    '====',
    'Zg==AA',
    '_w==',
    '-w==',
    'Zg==\v',
    'Zg==\u00a0',
    'ＡAAA',
    'Zm!9v'
  ]) {
    await reject(`return atob(${JSON.stringify(input)});`, 'invalid_operation');
  }

  for (let input of ['Ā', '😀']) {
    await reject(`return btoa(${JSON.stringify(input)});`, 'invalid_operation');
  }

  for (let name of ['atob', 'btoa']) {
    await reject(`return ${name}();`, 'invalid_operation');
    await reject(`return ${name}("", "");`, 'invalid_operation');

    for (let input of ['null', 'undefined', '123', '[]', '{}']) {
      await reject(`return ${name}(${input});`, 'type');
    }

    await expect(
      `let called = false;
       class Payload { toString() { called = true; return ""; } }
       try { ${name}(new Payload()); } catch (error) { return [error instanceof TypeError, called]; }`,
      [true, false]
    );
  }
});

test('atob and btoa are reserved direct calls', async () => {
  for (let name of ['atob', 'btoa']) {
    assert.equal(isCapabilityName(name), false);
    assert.equal(isCapabilityName(`${name}.encode`), false);
    await reject(`let ${name} = 1; return 0;`, 'semantic');
    await reject(`return ${name};`, 'undefined_binding');
    await reject(`return ${name}.call(null, "");`, 'permission');
    await reject(`return ${name}?.("");`, 'semantic');
  }
});

test('atob and btoa enforce UTF-8 output size, fuel and allocation limits', async () => {
  await reject('try { btoa("aaaa"); } catch { return 0; }', 'memory', { stringBytes: 4 });
  await expect('return atob("/w==");', 'ÿ', { stringBytes: 4 });
  await expect('return atob("////");', 'ÿÿÿ', { stringBytes: 6 });
  await reject('try { atob("////"); } catch { return 0; }', 'memory', { stringBytes: 5 });

  for (let expression of ['atob(encoded)', 'btoa(encoded)']) {
    let source = `let encoded = "A".repeat(512);
      for (let i = 0; i < 10; i++) {
        try { ${expression}; } catch { return 0; }
      }
      return 1;`;

    await expect(source, 1);
    await reject(source, 'fuel', { fuel: 3000 });
    await reject(source, 'memory', { allocationBytes: 4000 });
  }
});
