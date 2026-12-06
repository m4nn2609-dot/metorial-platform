import { conformance } from './fixtures/conformance.mjs';

let record = calls => ({
  name: 'effects.note',
  args: ['json'],
  result: 'json',
  maxCalls: 10,
  timeoutMs: 2000,

  authorize: () => true,
  handle: (args, { executionId, tenantId, principalId }) => {
    calls.push([{ executionId, tenantId, principalId }, args]);
    return args[0];
  }
});

conformance(
  [
    ...[
      ['V01', 'false', false],
      ['V02', '-0', 0],
      ['V03', '""', ''],
      ['V04', '[]', []],
      ['V05', '{}', {}],
      ['V06', 'null', null]
    ].map(([id, literal, output]) => ({
      id,
      title: `exact result for ${literal}`,
      requirements: ['TST-03', 'TST-04'],
      source: `return ${literal};`,
      output
    })),
    {
      id: 'V07',
      title: 'lexical closures, independent frames and left-to-right operands',
      requirements: ['TST-05', '§5 Evaluation order', '§5 Closures'],
      source: `
      let log = [];
      let note = (n) => { log.push(n); return n; };
      let counters = (value) => () => ++value;
      let a = counters(0);
      let b = counters(10);
      let lexical = (value) => a();
      let precedence = note(2) + note(3) * note(4);
      return [precedence, log, a(), b(), lexical(90), a(), b()];`,
      output: [14, [2, 3, 4], 1, 11, 2, 3, 12]
    },
    {
      id: 'V08',
      title: 'skipped operations, nested assignment, and one lvalue evaluation',
      requirements: ['§5 Evaluation order', '§5 Syntax extensions'],
      source: `
      let values = [10];
      let get = () => { effects.note("base"); return values; };
      let index = () => effects.note(0);
      get()[index()] += effects.note(3);
      let a = false;
      let b = true;
      let c = 1;
      a &&= effects.note(true);
      b ||= effects.note(false);
      c ??= effects.note(9);
      let d = [false && effects.note(true), true || effects.note(false),
        5 ?? effects.note(8), null?.[effects.note(0)] == undefined, false ? effects.note(0) : 1];
      let e = 0;
      e = c = effects.note(6);
      return [values, a, b, d, e, c];`,
      capabilities: ['effects.note'],
      calls: [['base'], [0], [3], [6]],
      metrics: { externalCalls: 4 },
      output: [[13], false, true, [false, true, 5, true, 1], 6, 6]
    },
    {
      id: 'V09',
      title: 'loop update, switch fallthrough and finally on control transfer',
      requirements: ['§5 Loops', '§5 Switch', '§5 Exceptions'],
      source: `
      let events = [];
      for (let i = 0; i < 3; i++) {
        try {
          switch (i) {
            case 0: continue;
            case 1: events.push("case");
            default: events.push("default"); break;
          }
          events.push(i);
        } finally { events.push("finally"); }
      }
      let n = 0;
      do { n++; continue; } while (n < 2);
      while (false) { events.push("incorrect"); }
      return [events, n];`,
      output: [['finally', 'case', 'default', 1, 'finally', 'default', 2, 'finally'], 2]
    },
    {
      id: 'V10',
      title: 'ordinary failures preserve prior changes and rethrow identity',
      requirements: ['TST-10', 'DIA-09', '§5 Exceptions'],
      source: `
      let value = { code: "fuel" };
      let log = [];
      try {
        try { effects.note("effect"); throw value; }
        catch (error) { log.push(error === value); throw error; }
        finally { log.push("inner finally"); }
      } catch (error) { log.push(error.code); }
      let work = () => { try { return 7; } finally { log.push("return finally"); return 8; } };
      return [work(), log];`,
      capabilities: ['effects.note'],
      calls: [['effect']],
      output: [8, [true, 'inner finally', 'fuel', 'return finally']]
    },
    {
      id: 'V11',
      title: 'receiver capture and inherited accessor evaluate each operation once',
      requirements: ['§5 Evaluation order', '§5 Accessors', '§9 External capabilities'],
      source: `
      class Base {
        #data = 3;
        get data() { effects.note("get"); return this.#data; }
        set data(value) { effects.note(value); this.#data = value; }
      }
      class Child extends Base {}
      let item = new Child();
      let label = () => effects.note("data");
      item[label()] += effects.note(5);
      return item.data;`,
      capabilities: ['effects.note'],
      calls: [['data'], ['get'], [5], [8], ['get']],
      output: 8
    },
    {
      id: 'V12',
      title:
        'extensionless library closure reads mutated JSON, resets and keeps one capability budget',
      requirements: ['§8 mixed formats', 'TST-06'],
      files: [
        [
          '/main.ms',
          'import read from "./library"; import data from "./data.json"; data.x += 8; return read();'
        ],
        [
          '/library.mjs',
          'import data from "./data.json"; export default () => effects.note(data.x);'
        ],
        ['/data.json', '{"x":1}']
      ],
      capabilities: ['effects.note'],
      calls: [[9]],
      limits: { externalCalls: 1 },
      metrics: { externalCalls: 1, dataModulesPrepared: 1, modulesInitialized: 3 },
      output: 9
    },
    {
      id: 'V13',
      title: 'callback snapshot, lexical mutation, suspension and predicate short circuit',
      requirements: ['§7 Arrays', '§9 External capabilities'],
      source: `
      let a = [1, 2, 3];
      let calls = 0;
      let found = a.find((x) => {
        calls++;
        if (x == 1) { a.push(9); }
        return effects.note(x) == 2;
      });
      return [found, calls, a];`,
      capabilities: ['effects.note'],
      calls: [[1], [2]],
      output: [2, 2, [1, 2, 3, 9]]
    }
  ],
  { capabilities: [record] }
);
