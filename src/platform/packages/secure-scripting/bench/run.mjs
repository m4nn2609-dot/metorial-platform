import { cpus, platform, release, arch } from 'node:os';
import { createScripting, encodeBundle, encodeData, parse } from '../dist/index.js';

let image = process.env.SECURE_SCRIPTING_DOCKER_IMAGE;
let engine = createScripting({
  isolation: image ? { mode: 'docker', image } : { mode: 'development' },
  capabilities: [
    {
      name: 'mcpServer.callTool',
      args: ['string', { type: 'object', fields: {} }],
      result: 'json',
      maxCalls: 1,
      timeoutMs: 2000,
      authorize: ([tool], ctx) => tool === 'whoami' && ctx.principalId === 'benchmark',
      handle: async () => ({ data: { id: '42', name: 'Ada', email: 'ada@example.test' } })
    }
  ]
});
let input = encodeData(Array.from({ length: 240 }, (_, i) => ({ id: i, name: ' Ada ' })));
let id = 0;
let layeredModules = (width, layers, repeat = 1) => {
  let paths = Array.from({ length: layers }, (_, level) =>
    Array.from({ length: width }, (_, index) => `/layer${level}-${index}.ms`)
  );
  let star = paths => paths.map(path => `export * from ".${path}"; `.repeat(repeat)).join(' ');
  let files = [['/main.ms', star(paths[0]) + ' return 7;']];
  for (let [level, row] of paths.entries()) {
    for (let [index, path] of row.entries()) {
      files.push([
        path,
        level + 1 === layers ? `export let value${index} = ${index};` : star(paths[level + 1])
      ]);
    }
  }

  return encodeBundle('/main.ms', files);
};

let assetBundle = (rows, malformed = false) =>
  encodeBundle('/main.ms', [
    [
      '/main.ms',
      'import rows from "./rows.json"; import prompt from "./prompt.txt"; return [rows.length, prompt.length];'
    ],
    [
      '/rows.json',
      malformed
        ? '{"values":[' + '1,'.repeat(rows) + '1],"values":[]}'
        : JSON.stringify(
            Array.from({ length: rows }, (_, n) => ({ id: n, label: 'item-' + n }))
          )
    ],
    ['/prompt.txt', 'α💡 \r\n'.repeat(1024)]
  ]);

let observations = [
  [
    'identity + IPC capability',
    'let r = mcpServer.callTool("whoami", {}); return {sub:r.data.id,name:r.data.name,email:r.data.email};'
  ],
  [
    'bounded transform',
    'let out = []; for (let item of input) { out.push({id:item.id,name:item.name.trim()}); } return out;',
    input
  ],
  ['for loop', 'let sum = 0; for (let i=0; i<1000; i++) { sum += i; } return sum;'],
  [
    'nested guest calls',
    'let f=(a)=>{let g=(b)=>{return a+b;};return g(2);}; let n=0; for(let i=0;i<100;i++){n+=f(i);} return n;'
  ],
  ['large string', `let x = "${'a'.repeat(5500)}"; return (x + x).trim();`],
  [
    'class and closure',
    'class Counter { n=0; get number(){return this.n;} set number(v){this.n=v;} } let c=new Counter(); let update=(x)=>c.number+=x; let i=0; for(;i<120;i++){update(1);} return c.number;'
  ],
  [
    'array callback and sort',
    'let a=[];for(let i=200;i>0;i--){a.push(i);}return a.sort((a,b)=>a-b).map(x=>x+1);'
  ],
  [
    'regex compile and matching',
    'let r=/^(?<name>a+)b$/;let i=0;for(;i<100;i++){r.test("aaaaaaaaab");}return r.exec("aab");'
  ],
  [
    'regex nested expansion rejected',
    'return /(?:a{100}){100}/.test("aaaa");',
    undefined,
    'fuel'
  ],
  [
    'exception-heavy',
    'let count=0;for(let i=0;i<120;i++){try{throw new Error("business");}catch(e){if(e instanceof Error){count++;}}finally{count++;}}return count;'
  ],
  ['hostile loop', 'for (;;) {}', undefined, 'fuel'],
  ['mixed JSON and UTF-8 data bundle', assetBundle(600)],
  ['late duplicate JSON key', assetBundle(8000, true), undefined, 'json_syntax'],
  ['star export diamond graph', layeredModules(7, 7)],
  ['star export graph exceeds edge limit', layeredModules(10, 6, 2), undefined, 'memory']
];

let run = async (observation, tenant = 0) => {
  let [label, source, input, expected] = observation;
  let result = await engine.execute({
    program: typeof source === 'string' ? { source } : { bundle: source },
    input,
    identity: {
      executionId: String(++id),
      tenantId: `tenant-${tenant}`,
      principalId: 'benchmark'
    },
    capabilities: label === 'identity + IPC capability' ? ['mcpServer.callTool'] : []
  });

  if (result.ok ? expected : result.diagnostic.code !== expected)
    throw new Error(JSON.stringify(result));

  return result.metrics;
};

let median = (data, field) =>
  data.map(item => item[field]).sort((a, b) => a - b)[Math.floor(data.length / 2)];

console.log(
  JSON.stringify({
    runtime: process.versions.bun ?? process.versions.node,
    platform: platform(),
    release: release(),
    arch: arch(),
    cpu: cpus()[0]?.model,
    isolation: image ?? 'development',
    initialHostRssBytes: process.memoryUsage.rss()
  })
);

try {
  for (let observation of observations) {
    await run(observation);
    let series = [];
    for (let i = 0; i < 10; i++) series.push(await run(observation));

    console.log(
      JSON.stringify({
        case: observation[0],
        medianWallMs: median(series, 'wallMs'),
        medianActiveMs: median(series, 'activeMs'),
        medianPreparationMs: median(series, 'preparationMs'),
        modulesLinked: series[0].modulesLinked,
        moduleEdges: series[0].moduleEdges,
        moduleWork: series[0].moduleWork,
        modulePreparationBytes: series[0].modulePreparationBytes,
        dataPreparationBytes: series[0].dataPreparationBytes,
        jsonPreparationWork: series[0].jsonPreparationWork,
        jsonItems: series[0].jsonItems,
        fuel: series[0].fuelConsumed,
        guestCalls: series[0].guestCalls,
        regexSearches: series[0].regexSearches,
        peakBytes: series[0].peakBytes,
        allocatedBytes: series[0].allocatedBytes
      })
    );
  }

  let start = performance.now();
  await Promise.all(Array.from({ length: 16 }, (_, i) => run(observations[0], i)));
  console.log(
    JSON.stringify({ case: '16 concurrent identity calls', wallMs: performance.now() - start })
  );

  for (let count of [50, 200, 800]) {
    let source = '1+2;'.repeat(count) + 'return 0;';
    let start = performance.now();
    let result;
    for (let i = 0; i < 20; i++) result = parse(source);
    if (!result?.ok) throw new Error('Parser benchmark failed');

    console.log(
      JSON.stringify({
        case: 'parser scaling',
        meanMs: (performance.now() - start) / 20,
        ...result.stats
      })
    );
  }

  console.log(JSON.stringify({ finalHostRssBytes: process.memoryUsage.rss() }));
} finally {
  await engine.close();
}
