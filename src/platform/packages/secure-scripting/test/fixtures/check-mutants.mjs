import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

let root = fileURLToPath(new URL('../..', import.meta.url));
let require = createRequire(import.meta.url);
let mutants = [
  [
    'precedence',
    'language/parser/expressions',
    'parser-conformance',
    'P01',
    [["['+', 5]", "['+', 7]"]]
  ],
  [
    'accept valid prefix',
    'language/parser/statements',
    'diagnostics',
    'D06',
    [
      [
        '(terminator === undefined || !this.at(terminator))',
        "(terminator === undefined ? !this.at('}') : !this.at(terminator))"
      ]
    ]
  ],
  [
    'optional semicolon at EOF',
    'language/parser/token-reader',
    'diagnostics',
    'D02',
    [
      [
        '    expect(text) {',
        "    expect(text) {\n        if (text === ';' && this.peek().kind === 'eof') return this.peek();"
      ]
    ]
  ],
  [
    'eager logical operand',
    'runtime/interpreter/expressions',
    'conformance',
    'V08',
    [
      [
        'requireBoolean(left) && requireBoolean(await this.expression(node.right, scope))',
        '((right) => requireBoolean(left) && requireBoolean(right))(await this.expression(node.right, scope))'
      ]
    ]
  ],
  [
    'dynamic scope',
    'runtime/interpreter/calls',
    'conformance',
    'V07',
    [
      [
        '    call = async (node, scope) => {',
        '    call = async (node, scope) => {\n        this.lastCaller = scope;'
      ],
      [
        'this.invokeRoutine(value.routine, value.scope, args)',
        'this.invokeRoutine(value.routine, this.lastCaller, args)'
      ]
    ]
  ],
  [
    'missing for update',
    'runtime/interpreter/statements',
    'conformance',
    'V09',
    [['if (node.update !== null)', 'if (false)']]
  ],
  [
    'double callback',
    'stdlib/arrays',
    'conformance',
    'V13',
    [
      [
        'let value = await this.callback(callback, reduce ? [accumulator, current] : [current]);',
        'await this.callback(callback, reduce ? [accumulator, current] : [current]);\n            let value = await this.callback(callback, reduce ? [accumulator, current] : [current]);'
      ]
    ]
  ],
  [
    'fatal exception reaches guest finally',
    'common/diagnostics',
    'extensions',
    'regex and callback exhaustion',
    [["code === 'type' ||", "code === 'fuel' || code === 'type' ||"]]
  ],
  [
    'missing fuel preflight',
    'runtime/values/meter',
    'runtime',
    'monotonic meter enforces exact limits',
    [['if (units > this.limits.fuel - this.fuel)', 'if (false)']]
  ],
  [
    'missing allocation preflight',
    'runtime/values/meter',
    'runtime',
    'monotonic meter enforces exact limits',
    [
      [
        'if (bytes > this.limits.memoryBytes - this.allocated ||\n            bytes > this.limits.allocationBytes - this.allocated)',
        'if (false)'
      ]
    ]
  ],
  [
    'authorization bypass',
    'capabilities/dispatch',
    'execution-lifecycle',
    'E02',
    [['if (authorized !== true)', 'if (false)']]
  ],
  [
    'data cache shared across executions',
    'modules/linker/linker',
    'conformance',
    'V12',
    [
      ['export let linkBundle =', 'let cachedData;\nexport let linkBundle ='],
      [
        "data: inPhase('preparation', () => this.prepareData(file))",
        "data: cachedData ??= inPhase('preparation', () => this.prepareData(file))"
      ]
    ]
  ],
  [
    'dependency attributed to entry',
    'modules/linker/errors',
    'diagnostics',
    'D18',
    [
      [
        'new ScriptFault(error.code, error.message, error.span ?? span, file, error.phase)',
        'new ScriptFault(error.code, error.message, error.span ?? span, "/main.ms", error.phase)'
      ]
    ]
  ],
  [
    'unbounded diagnostic',
    'common/diagnostics',
    'diagnostics',
    'D27',
    [['let truncated = message.length > diagnosticMessageUnits;', 'let truncated = false;']]
  ],
  [
    'grant every registered library',
    'modules/snapshot/registry',
    'internal-modules',
    'INT dead requires',
    [
      [
        '        if (grants.length === 0)',
        '        grants = [...this.definitions.keys()];\n        if (grants.length === 0)'
      ]
    ]
  ],
  [
    'resolve library-relative imports in caller root',
    'modules/linker/linker',
    'internal-modules',
    'INT exact bare names',
    [
      [
        'resolveModule(file.path, specifier, root.files',
        'resolveModule(file.path, specifier, this.bundle.files'
      ]
    ]
  ],
  [
    'retain stale source after replacement',
    'modules/snapshot/registry',
    'internal-modules',
    'INT registry validates',
    [['this.definitions.set(name, bytes);', 'this.definitions.set(name, previous ?? bytes);']]
  ],
  [
    'skip aggregate file admission',
    'modules/snapshot/format',
    'internal-modules',
    'INT aggregate admission',
    [['total.files > limits.bundleFiles ||', 'false ||']]
  ],
  [
    'omit cycle detection across roots',
    'modules/linker/linker',
    'internal-modules',
    'INT dead requires',
    [['if (this.nodes.get(target)?.depth === 0)', 'if (false)']]
  ],
  [
    'accept resolved writes to constant bindings',
    'language/validation/semantics',
    'language-extensions',
    'CON-10 rejects',
    [["if (binding.kind === 'constant')", 'if (false)']]
  ],
  [
    'discard defensive immutable-cell check',
    'runtime/interpreter/references',
    'language-extensions',
    'v1 representation is explicit',
    [
      [
        'if (!binding.writable || binding.alias !== undefined || binding.value === undefined)',
        'if (binding.alias !== undefined || binding.value === undefined)'
      ]
    ]
  ],
  [
    'collapse top-level undefined into JSON null',
    'engine/run-core',
    'language-extensions',
    'UND-EMPTY-0',
    [
      [
        '{ ok: true, resultKind: result.resultKind, metrics }',
        '{ ok: true, output: Buffer.from("null"), metrics }'
      ]
    ]
  ],
  [
    'accept an unsupported executable version',
    'language/validation/structure',
    'language-extensions',
    'v1 representation is explicit',
    [['if (program.version !== executableVersion)', 'if (false)']]
  ]
];

let temporary = await mkdtemp(join(tmpdir(), 'secure-script-mutants-'));

let run = (suite, name) =>
  spawnSync(
    process.execPath,
    [
      '--max-old-space-size=256',
      '--test',
      '--test-timeout=5000',
      '--test-name-pattern',
      name,
      `test/${suite}.test.mjs`
    ],
    {
      cwd: temporary,
      env: {},
      encoding: 'utf8',
      timeout: 8000,
      maxBuffer: 512 * 1024
    }
  );

try {
  await cp(join(root, 'dist'), join(temporary, 'dist'), { recursive: true });
  await cp(join(root, 'test'), join(temporary, 'test'), { recursive: true });
  await writeFile(join(temporary, 'package.json'), '{"type":"module"}');
  await mkdir(join(temporary, 'node_modules'));
  await symlink(
    await realpath(dirname(require.resolve('re2-wasm/package.json'))),
    join(temporary, 'node_modules', 're2-wasm'),
    'dir'
  );

  for (let [description, component, suite, testName, edits] of mutants) {
    let path = join(temporary, 'dist', `${component}.js`);
    let original = await readFile(path, 'utf8');
    let changed = original;
    for (let [from, to] of edits) {
      assert.equal(changed.split(from).length, 2, `Stale mutant: ${description}`);
      changed = changed.replace(from, to);
    }

    let baseline = run(suite, testName);
    assert.equal(
      baseline.status,
      0,
      `Baseline ${description}: ${baseline.error ?? baseline.stdout ?? baseline.stderr}`
    );
    assert.match(baseline.stdout, /# pass 1\b/, description);

    await writeFile(path, changed);
    let result = run(suite, testName);
    await writeFile(path, original);
    assert.equal(result.error, undefined, `Mutation runner error: ${description}`);
    assert.equal(result.status, 1, `Mutation survived: ${description}\n${result.stdout}`);
    assert.match(result.stdout, /not ok \d+ - .*\n/, description);
    assert.doesNotMatch(
      result.stdout,
      /SyntaxError|test timed out|ERR_MODULE_NOT_FOUND/,
      description
    );
    process.stdout.write(`detected: ${description} (${testName})\n`);
  }
} finally {
  await rm(temporary, { recursive: true, force: true });
}
