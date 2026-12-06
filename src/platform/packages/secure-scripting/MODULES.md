# Virtual modules

Use `encodeBundle(entry, files)` with `engine.execute({ program: { bundle }, identity, ... })`
for multi-file source. The entry and every manifest key use a canonical virtual path such as
`/main.ms` or `/lib/format.mjs`. Each item in `files` is a `[path, sourceString]` pair.
The helper produces a `Uint8Array`, checks sizes and Unicode before encoding, and accepts only
arrays with own data properties. Direct encoded submissions are also checked in the worker.
The worker parses reachable sources only. All files count against admission, including unreachable
ones, and every file must have valid framing, a canonical supported path, and well-formed UTF-8.

The host must authenticate the caller and authorize reading every source before assembling the
bundle. It selects the entry, principal, grant, signal, and limits just as for single-source
execution. Tools or services that read storage enforce their own quotas before passing data
to the engine. The supervisor checks framing, reserves tenant and global admission capacity,
and snapshots program and input bytes synchronously during submission. A caller may then
reuse its buffer. The bundle format accepts source only. The standalone `source`,
`representation`, and `/language` APIs retain their existing contract and do not load modules.
Use the package encoder for application-generated bundles.

## Runnable host example

```typescript
import { createScripting, decodeData, encodeBundle } from '@metorial/secure-scripting';

let engine = createScripting({
  isolation: { mode: 'development' },
  capabilities: [
    {
      name: 'identity.read',
      args: [],
      result: 'string',
      maxCalls: 1,
      timeoutMs: 1_000,
      authorize: (_args, ctx) => ctx.principalId === 'demo',
      handle: async () => 'Ada'
    }
  ]
});

let cancellation = new AbortController();
try {
  let bundle = encodeBundle('/main.ms', [
    [
      '/main.ms',
      `import { name, count, increment } from './lib/identity.js';
       import * as counters from './lib/identity';
       import legacy from './legacy.cjs';
       increment();
       return [name(), count, counters.count, legacy.domain];`
    ],
    [
      '/lib/identity.js',
      `import format from './format.mjs';
       let suffix = '!';
       export let count = 0;
       export let increment = () => { count += 1; };
       export let name = () => format(identity.read()) + suffix;`
    ],
    ['/lib/format.mjs', 'export default value => value.trim().toLowerCase();'],
    ['/legacy.cjs', 'exports.domain = "example.com";']
  ]);

  let result = await engine.execute({
    program: { bundle },
    identity: { executionId: 'example', tenantId: 'example', principalId: 'demo' },
    capabilities: ['identity.read'],
    signal: cancellation.signal
  });

  if (!result.ok) console.log(result.diagnostic);
  else if ('output' in result) console.log(decodeData(result.output)); // ["ada!", 1, 1, "example.com"]
} finally {
  await engine.close();
}
```

A CommonJS entry can use the same ES files. `require('./lib/identity.js')` returns the ES
namespace, so `increment()` followed by reading `count` through that namespace observes
the updated cell. `require('./legacy.cjs')` returns the completed CommonJS export directly.
A library cannot access another module's local `suffix` through scope lookup. Capabilities are
execution-wide, and the same grant and authorization apply inside the library's `name()` closure.

## Host-registered libraries

Register guest code in the owning engine, and select each authorized internal name explicitly
for an execution. Keep `internalModules` and capability grants in trusted host policy.

```typescript
import { createScripting, decodeData } from '@metorial/secure-scripting';

let engine = createScripting({ isolation: { mode: 'development' } });
try {
  engine.registerInternalModule('@shared/format', 'export const clean = text => text.trim();');
  engine.registerInternalModule('@shared/config', {
    entry: '/defaults.json',
    files: [['/defaults.json', '{"greeting":"  hello  "}']]
  });
  let result = await engine.execute({
    identity: { executionId: 'example', tenantId: 'demo', principalId: 'reader' },
    internalModules: ['@shared/format', '@shared/config'],
    program: {
      source: `
        import { clean } from "@shared/format";
        import defaults from "@shared/config";
        return clean(defaults.greeting);
      `
    }
  });
  if (result.ok && 'output' in result) console.log(decodeData(result.output));
} finally {
  await engine.close();
}
```

A string registers a one-file `/main.ms` ES module. To select a different code format,
raw text or JSON, supply an explicit entry and file pairs. Entry and relative paths are
canonical per library. A named JSON entry has one default export, and a named text entry
returns exact UTF-8 content. The designated execution entry must remain code. A library code
entry is a dependency and cannot use top-level return. Use normal ESM and restricted CJS
interop for bare names, including default CJS imports, ESM namespaces returned by literal
`require()`, and direct JSON/text require values.

Each segment of the public name contains ASCII letters, digits, underscores or hyphens.
Use optional slash-separated segments. A leading `@` requires at least two segments. Names
are case-sensitive. Dots, empty segments, percent escapes, schemes and trailing separators
are unavailable. A scoped name such as `@shared/format` gives the owner a clear naming
convention. Even `fs` is an ordinary guest library if a trusted host registers and grants it.

`registerInternalModule` rejects a duplicate name. `replaceInternalModule` requires an existing
name and atomically installs a checked replacement. `removeInternalModule` reports whether a
definition existed. These synchronous management methods throw a structured admission error for
invalid configuration. The registry belongs to the engine owner. Use separate engines or
trusted management policy when different administrators own different libraries. Registration
holds only copied sources. Closing the engine releases the registry. Active executions continue
using their selected source revision until cancellation or completion.

Bare names resolve only in the execution's immutable grant snapshot. Unknown and unauthorized
bare imports produce the same `unavailable_internal` reason, including in unreachable literal
requires. A library may resolve relatives inside its own root and must use the exact granted
bare name for cross-library dependencies. Imports cannot reach another root's private path.
Each admitted file is validated within the same dependency graph. Each initialized value, cell,
class brand or failure is execution-owned. An internal library uses the current execution's
principal, tenant, capability grants, audit and quotas. Source and data intended to remain secret
must stay outside grantable libraries. No native package resolver, filesystem or service callback
participates in resolution.

With source input, supplying `internalModules` enables module syntax using the virtual entry
`/main.ms`. Supply an empty grant list for that source mode with no named libraries.
With an existing bundle, supply grants beside the program descriptor. Executable AST bytes
use the standalone API and have no module grants.

The engine defaults to 64 current registry definitions and 4 MiB of current encoded definitions
plus names. A replacement can transiently retain its preceding encoded definition during
validation and copying. The execution defaults admit at most 16 names of at most 128 ASCII
bytes each, including names with no reachable dependency. All selected files share the
existing bundle file, source-byte and data-byte ceilings with the caller. The registered
bundles add bounded framing to existing supervisor tenant/service retained-byte limits.
Source revisions retained by active or queued executions count against those limits.
Preparation, fuel, storage, output and capability usage remain global within the execution.

## Resolution and linking

The suffix is the last dot and the characters after it. A leading dot alone does not count
as a suffix, and a trailing dot is part of an exact filename. Classification is case-sensitive.

| Suffix               | Module kind           |
| -------------------- | --------------------- |
| `.ms`, `.js`, `.mjs` | Guest ES module       |
| `.cjs`               | Guest CommonJS module |
| `.json`              | Strict JSON data      |
| Other or absent      | Literal UTF-8 text    |

Relative specifiers start with `./` or `../`. Relative `.` and `..` segments resolve from the
importer's virtual directory. Any step above the current root fails immediately. Repeated
separators, control characters, protocols, absolute paths, backslashes and percent escapes are
rejected. Bare specifiers only match exact authorized internal registrations.

A basename containing a dot matches its exact filename, including dotfiles, trailing dots and
dotted code basenames. A dotless basename checks the exact file and the four code suffixes. It
must match exactly one candidate. Use an explicit code suffix to select among code files. When a
suffixless asset collides with code, rename or remove the collision to import the asset.
`./settings` never probes `./settings.json`. Directories, index files, package manifests,
import attributes and raw-loader queries are unavailable.

The worker scans all reachable files and links static imports, re-exports, and literal
`require` targets before running guest code. A require in a dead branch still has to resolve.
Any cycle or unknown named export rejects the program. Explicit exports take precedence over
stars, and stars that resolve a name to the same underlying binding agree. Distinct underlying
bindings with the same star name cause a link failure. Star exports exclude `default`.

## Runtime semantics

| Feature                       | Guest behavior                                                                                                                                                                                                                                                                                                         |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ES evaluation order           | Static dependencies, including re-exports, initialize recursively in source declaration order before the importer body. A late declaration still initializes early.                                                                                                                                                    |
| CommonJS evaluation order     | Literal `require` calls initialize dependencies on demand. An unreached call has no initializer side effects.                                                                                                                                                                                                          |
| Entry result                  | Top-level `return` is allowed only in the designated entry. Falling through produces the successful undefined result kind. Exports stay within the execution.                                                                                                                                                          |
| Modules and namespaces        | Named imports and re-exports are read-only live aliases. `export default expression` evaluates once. `export { local as default }` remains live. Namespace indexing and dot access can read exported names. Missing namespace names raise a catchable `ReferenceError` with code `MODULE_REFERENCE`.                   |
| Namespace restrictions        | Namespace handles are opaque and read-only. Object spread, enumeration, object destructuring, and serialization are unavailable for them.                                                                                                                                                                              |
| CommonJS facade               | Only direct `module.exports` is available. The initial local `exports` points to the same dictionary. Reassigning either leaves the other pointing to its existing value. After initialization the slot is read-only, including inside previously exported functions. The object held in the slot remains mutable.     |
| Interoperability              | ES imports of CommonJS see one synthetic `default`. An ES namespace for CommonJS exposes only `default`. A CommonJS require of ES receives the ES namespace.                                                                                                                                                           |
| Classes                       | The restricted base-class rule applies across files. Import an ES named class declaration through a static binding to extend it. A dynamically obtained class may be called through the existing `new Name(...)` grammar after assignment to a lexical name.                                                           |
| Failure                       | Initialization runs at most once. Ordinary exceptions are cached and rethrown at later require call sites. Loader-mediated reads cannot expose partial exports. Explicit publication through permitted guest interactions and prior external side effects are not rolled back. Fatal faults bypass all guest handlers. |
| Unsupported JS and Node forms | Dynamic `import('./lib')`, `import.meta`, import assertions and attributes, `import type`, computed or indirect `require`, `require.resolve`, `module['exports']`, Node globals, native packages, and cyclic evaluation.                                                                                               |

The file extension selects a guest grammar. Existing Node packages and arbitrary JavaScript may
use constructs outside that grammar. Files in one bundle intentionally share guest values and
capabilities. Use separately authorized executions to isolate tenants.

## JSON and text

```typescript
let bundle = encodeBundle('/main.ms', [
  [
    '/main.ms',
    `import settings from './settings.json';
    import * as settingsModule from './settings.json';
    import legacy from './legacy';
    import license from './LICENSE';
    settings.enabled = true;
    return [settingsModule.default.enabled, legacy.settings.enabled, license];`
  ],
  ['/legacy.cjs', 'exports.settings = require("./settings.json");'],
  ['/settings.json', '{"enabled":false}'],
  ['/LICENSE', 'License notice\r\n']
]);
```

This returns `[true, true, "License notice\r\n"]`. All aliases, re-exports, and requires of a
canonical JSON module share the same ordinary mutable guest data in one execution. Each new
execution builds fresh values. Data files have exactly one `default` export, which is available
through a namespace's `default` member or a CommonJS require. Star re-exports contribute no
names. JSON object properties never create named exports.

JSON modules use the guest JSON reader. A complete document may have any JSON root, including
`null`. Duplicate keys, unpaired surrogates, non-finite numbers, leading BOMs, trailing text,
and JSON extensions such as comments and trailing commas are rejected. A reachable JSON file
is validated even when its only require is in a dead branch. An unreachable JSON file still
counts against admission and must be valid UTF-8.

Text imports preserve the entire decoded string, including a leading BOM, CRLF, embedded NUL,
whitespace, and literal backslashes. A `.JSON`, `.node`, or `.wasm` file is text when its
UTF-8 is valid. These strings are opaque to the loader and may contain hostile content. Host
code must authorize any downstream renderer or interpreter separately.

## Diagnostics and limits

Worker diagnostics can include a verified canonical virtual `file` and UTF-16 `span`. The
supervisor accepts a file identifier only if it exists in the submitted snapshot. Invalid
manifests use `admission`. Dependency and export resolution errors use `module_link`, and
parser or lexical validation failures retain their existing codes. Reachable invalid JSON uses `json_syntax` with its virtual file and a bounded UTF-16 span. Admission, parse, and link
failures precede execution and cannot be caught in guest code.

| Host policy key                                    |   Default |
| -------------------------------------------------- | --------: |
| `bundleFiles`                                      |        64 |
| `sourceBytes` per code or data file                |    65,536 |
| `bundleDataBytes` across all JSON and text files   |   262,144 |
| `jsonNumberChars` per JSON number                  |       128 |
| `bundleSourceBytes` across all files               |   524,288 |
| `modulePathBytes` / `modulePathSegments`           |  512 / 32 |
| `moduleEdges`                                      |       512 |
| `moduleDepth` for graph and runtime initialization |        32 |
| `moduleDeclarations` per ES file                   |       128 |
| `moduleExports` per linked file                    |       256 |
| `moduleBindings` linker metadata entries           |     4,096 |
| `moduleWork`                                       | 2,000,000 |

Use `createScripting({ limits, ... })` to tighten policy, and execution `limits` to lower
individual budgets further. Parser work, tokens, AST nodes, validation work, preparation storage,
runtime memory, allocation, fuel, stack depth, external calls, bytes, and deadline remain shared.
Metrics report preparation, decode, parse, link and evaluation times, admitted byte and file
counts, linked and initialized modules, observed edges, failed modules, and existing runtime
usage. Data metrics include encoded bytes and counts by kind, lookup attempts, prepared assets, JSON work and items, preparation allocations and module cache hits. The result diagnostic gives the termination reason. Counts on rejected requests reflect the work reached when rejection occurred.

See [Data imports verification](DATA-IMPORTS-VERIFICATION.md) for coverage, benchmarks and isolation evidence.
