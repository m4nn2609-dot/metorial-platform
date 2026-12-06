import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendDiagnosticFrame, maxDiagnosticFrames } from '../dist/common/diagnostics.js';
import {
  ScriptFault,
  diagnosticFor,
  faultInPhase,
  moduleFault
} from '../dist/common/faults.js';
import { defaultLimits, resolveLimits } from '../dist/common/limits.js';

test('diagnostics expose only sanitized, bounded fault data', () => {
  let fault = new ScriptFault(
    'type',
    `bad\u0000\u202e${'x'.repeat(300)}`,
    { start: 1, end: 2 },
    '/a.js'
  );
  let diagnostic = fault.toDiagnostic('runtime', true);
  assert.equal(diagnostic.message.length, 256);
  assert.ok(diagnostic.message.startsWith('bad??x'));
  assert.ok(diagnostic.message.endsWith('...'));
  assert.deepEqual(
    { ...diagnostic, message: undefined },
    {
      code: 'type',
      message: undefined,
      phase: 'runtime',
      catchable: true,
      span: { start: 1, end: 2 },
      file: '/a.js'
    }
  );

  assert.deepEqual(diagnosticFor(new Error('secret'), 'worker'), {
    phase: 'worker',
    catchable: false,
    code: 'internal',
    message: 'Unexpected scripting failure'
  });
  assert.equal(
    diagnosticFor(new ScriptFault('syntax', 'x', undefined, undefined, 'lex'), 'parse').phase,
    'lex'
  );
});

test('fault phases are only assigned once and module faults carry their reason', () => {
  let fault = new ScriptFault('syntax', 'x');
  assert.equal(faultInPhase(fault, 'lex'), fault);
  assert.equal(fault.phase, 'lex');
  faultInPhase(fault, 'parse');
  assert.equal(fault.phase, 'lex');

  let foreign = new Error('x');
  assert.equal(faultInPhase(foreign, 'lex'), foreign);
  assert.equal(foreign.phase, undefined);

  let linked = moduleFault('cyclic_dependency', { start: 0, end: 1 });
  assert.equal(linked.code, 'module_link');
  assert.equal(linked.toDiagnostic().reason, 'cyclic_dependency');
  assert.equal(linked.message, 'Cyclic virtual module dependency');
});

test('diagnostic traces stop growing at the frame limit', () => {
  let fault = {};
  for (let index = 0; index < maxDiagnosticFrames + 2; index++)
    appendDiagnosticFrame(
      fault,
      'call',
      { start: index, end: index + 1 },
      index % 2 ? '/a.js' : undefined
    );
  assert.equal(fault.trace.length, maxDiagnosticFrames);
  assert.equal(fault.traceTruncated, true);
  assert.deepEqual(fault.trace[0], { kind: 'call', span: { start: 0, end: 1 } });
  assert.deepEqual(fault.trace[1], {
    kind: 'call',
    span: { start: 1, end: 2 },
    file: '/a.js'
  });
});

test('limit resolution only narrows host policy', () => {
  assert.deepEqual(resolveLimits(), defaultLimits);
  assert.equal(resolveLimits({ externalCalls: 0 }).externalCalls, 0);
  assert.throws(() => resolveLimits({ fuel: 0 }), RangeError);
  assert.throws(() => resolveLimits({ fuel: defaultLimits.fuel + 1 }), RangeError);
  assert.throws(() => resolveLimits({ fuel: 1.5 }), RangeError);
  assert.throws(() => resolveLimits({ unknown: 1 }), RangeError);
  assert.equal(resolveLimits({ fuel: 5 }, resolveLimits({ fuel: 10 })).fuel, 5);
  assert.throws(() => resolveLimits({ fuel: 11 }, resolveLimits({ fuel: 10 })), RangeError);
  assert.ok(Object.isFrozen(resolveLimits({ fuel: 5 })));
});
