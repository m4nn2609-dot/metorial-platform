import { copyFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { verifiedRegexArtifact } from '../dist/regex/native.js';

let target = new URL('../dist/regex-engine/', import.meta.url);
mkdirSync(target, { recursive: true });

for (let asset of ['re2.js', 're2.wasm']) {
  copyFileSync(verifiedRegexArtifact(asset), new URL(asset, target));
}

let requireModule = createRequire(import.meta.url);
copyFileSync(requireModule.resolve('re2-wasm/LICENSE'), new URL('LICENSE', target));
