import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultLimits, resolveLimits } from '../dist/common/limits.js';
import { encodeBundle } from '../dist/index.js';
import { InternalModules } from '../dist/modules/snapshot/registry.js';
import {
  inspectModuleSnapshot,
  snapshotFileSize,
  sourceBundle
} from '../dist/modules/snapshot/format.js';

let checkpoint = () => {};
let root = encodeBundle('/main.ms', [['/main.ms', 'import "a";']]);
let limits = defaultLimits;
let patches = [
  ['empty inner root', view => view.setUint32(4, 0)],
  ['no grant entries', view => view.setUint16(2, 0)],
  ['too many grant entries', view => view.setUint16(2, limits.internalModules + 1)],
  ['unbounded name length', view => view.setUint8(8 + root.length, 255)],
  ['empty name', view => view.setUint8(8 + root.length, 0)],
  ['forbidden name character', view => view.setUint8(9 + root.length, 47)]
];

test(
  'snapshot decoder rejects malformed framing and duplicate named roots',
  { timeout: 3000 },
  () => {
    let registry = new InternalModules(limits);
    registry.register('a', '', false);
    registry.register('b', '', false);
    let snapshot = registry.snapshot(root, ['a', 'b'], limits, checkpoint);

    let info = inspectModuleSnapshot(snapshot, limits, checkpoint);
    assert.deepEqual(
      info.libraries.map(library => library.name),
      ['a', 'b']
    );
    assert.deepEqual(info.counts, { files: 3, sourceBytes: 11, dataBytes: 0 });

    for (let [description, corrupt] of patches) {
      let copy = snapshot.slice();
      corrupt(new DataView(copy.buffer));
      assert.throws(
        () => inspectModuleSnapshot(copy, limits, checkpoint),
        { code: 'admission' },
        description
      );
    }

    let first = 8 + root.length;
    let second = first + 6 + info.libraries[0].bytes.length;
    let duplicate = snapshot.slice();
    duplicate[second + 1] = 'a'.charCodeAt(0);
    assert.throws(() => inspectModuleSnapshot(duplicate, limits, checkpoint), {
      code: 'admission'
    });
    assert.throws(
      () => inspectModuleSnapshot(snapshot.subarray(0, second), limits, checkpoint),
      { code: 'admission' }
    );
    assert.throws(() => inspectModuleSnapshot(snapshot.subarray(0, 3), limits, checkpoint), {
      code: 'admission'
    });
    assert.throws(
      () => inspectModuleSnapshot(snapshot.subarray(0, first + 2), limits, checkpoint),
      { code: 'admission' }
    );

    let trailing = new Uint8Array(snapshot.length + 1);
    trailing.set(snapshot);
    assert.throws(() => inspectModuleSnapshot(trailing, limits, checkpoint), {
      code: 'admission'
    });
  }
);

test(
  'snapshot file identity comes from the admitted manifest and closed registries release definitions',
  { timeout: 3000 },
  () => {
    let registry = new InternalModules(limits);
    registry.register('@scope/a', 'export default 1;', false);
    let snapshot = registry.snapshot(root, ['@scope/a'], limits, checkpoint);
    assert.equal(snapshotFileSize(snapshot, '/main.ms', limits, checkpoint), 11);
    assert.equal(snapshotFileSize(snapshot, '@scope/a:/main.ms', limits, checkpoint), 17);
    for (let path of [
      'no-such:/main.ms',
      '@scope/a:/missing.ms',
      '@scope/a:/../main.ms',
      '@scope//a:/main.ms',
      'physical-file'
    ]) {
      assert.equal(snapshotFileSize(snapshot, path, limits, checkpoint), undefined, path);
    }

    registry.clear();
    assert.throws(() => registry.register('a', '', false), /registry is closed/);
    assert.throws(() => registry.snapshot(root, ['@scope/a'], limits, checkpoint), {
      code: 'permission'
    });
    assert.equal(registry.snapshot(root, [], limits, checkpoint), root);
    assert.throws(
      () => sourceBundle(new Uint8Array(2), resolveLimits({ bundleSourceBytes: 1 })),
      { code: 'admission' }
    );
  }
);
