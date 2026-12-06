import { spawnSync } from 'node:child_process';
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

let root = fileURLToPath(new URL('..', import.meta.url));
let dist = join(root, 'dist');
let specifier = /(\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)(['"])(\.{1,2}\/[^'"]*)\2/g;

let files = directory =>
  readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    let path = join(directory, entry.name);
    if (entry.isDirectory()) return files(path);
    return /\.(?:js|d\.ts)$/.test(entry.name) ? [path] : [];
  });

let resolve = (file, request) => {
  let target = join(dirname(file), request);
  if (existsSync(`${target}.js`)) return `${request}.js`;
  if (
    existsSync(target) &&
    statSync(target).isDirectory() &&
    existsSync(join(target, 'index.js'))
  )
    return `${request}/index.js`;
  throw new Error(`Unresolved import '${request}' in ${relative(root, file)}`);
};

rmSync(dist, { recursive: true, force: true });

let tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
let compiled = spawnSync(process.execPath, [tsc, '-p', root], { stdio: 'inherit' });
if (compiled.status !== 0) process.exit(compiled.status ?? 1);

for (let file of files(dist)) {
  let source = readFileSync(file, 'utf8');
  if (file.endsWith('/types.js') && source.replace(/\/\/#.*$/gm, '').trim() !== 'export {};')
    throw new Error(`${relative(root, file)} must only declare types`);
  let rewritten = source.replace(
    specifier,
    (_, prefix, quote, request) => `${prefix}${quote}${resolve(file, request)}${quote}`
  );
  if (rewritten !== source) writeFileSync(file, rewritten);
}
