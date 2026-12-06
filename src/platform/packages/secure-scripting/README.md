# Secure scripting

`@metorial/secure-scripting` runs a small JavaScript-like language with explicit host grants. The
host library works with Node 22+ and Bun. Each engine has a pool of worker processes
(`workers`, default 2) that each run several independent execution contexts
(`maxActivePerWorker`, default 4), and a bounded queue (`maxQueued`, default 32). Scheduling is
fair across tenants without per-tenant caps. Set `tenantAffinity: 'dedicated'` to keep every
worker process to a single tenant for its lifetime. See [scheduling](DESIGN.md#scheduling-and-worker-pool). Create one engine per server process and call
`close()` during shutdown.

- [Language grammar](GRAMMAR.md)
- [Virtual modules, data imports and bundle API](MODULES.md)
- [Language and internal-module verification](LANGUAGE-EXTENSIONS-VERIFICATION.md)
- [Diagnostic contract](DIAGNOSTICS.md)
- [Conformance tests and verification](TESTING-VERIFICATION.md)
- [Language reference and security model](DESIGN.md)
- [Standard library and regular expressions](STDLIB.md)
- [Verification and requirements](VERIFICATION.md)
- [Virtual module verification](MODULES-VERIFICATION.md)
- [Data imports verification](DATA-IMPORTS-VERIFICATION.md)
- [Security review and fixes](SECURITY-REVIEW.md)

## API

Build the package with `bun run build`. The main entry point provides `createScripting`,
`encodeData`, `decodeData` and `encodeBundle`. The `@metorial/secure-scripting/language` entry point provides
`parse`, `serializeProgram` and `validate` without starting a worker. For remotely submitted
programs, use `execute` with source, serialized AST bytes or a source bundle so parsing and
validation are isolated.
The synchronous language tools have finite ceilings and accept an optional checkpoint, but execute
on the calling thread.

```typescript
import { createScripting, decodeData } from '@metorial/secure-scripting';

let engine = createScripting({
  isolation: { mode: 'development' },
  capabilities: [
    {
      name: 'mcpServer.callTool',
      args: ['string', { type: 'object', fields: {} }],
      result: {
        type: 'object',
        fields: {
          data: { type: 'object', fields: { id: 'string', name: 'string', email: 'string' } }
        }
      },
      maxCalls: 1,
      timeoutMs: 1_000,
      authorize: ([tool], context) =>
        tool === 'whoami' &&
        context.tenantId === 'demo' &&
        context.principalId === 'local-example',
      handle: async () => ({
        data: { id: '42', name: ' Ada ', email: 'ada@example.test' }
      })
    }
  ]
});

let cancellation = new AbortController();
try {
  let result = await engine.execute({
    identity: { executionId: 'request-42', tenantId: 'demo', principalId: 'local-example' },
    capabilities: ['mcpServer.callTool'],
    signal: cancellation.signal,
    program: {
      source: `
        let normalize = (user) => {
          return { sub: user.id, name: user.name.trim(), email: user.email };
        };
        let response = mcpServer.callTool("whoami", {});
        let output = [];
        for (let user of [response.data]) {
          output.push(normalize(user));
        }
        return output[0];
      `
    }
  });

  if (!result.ok) console.log(result.diagnostic);
  else if ('output' in result) console.log(decodeData(result.output));
  else console.log(result.resultKind);
} finally {
  await engine.close();
}
```

Call `cancellation.abort()` on request cancellation. Derive `identity` and the capability subset
from authenticated host policy. The example uses an in-memory tool. A real MCP authorizer must
check the trusted principal, tenant, resolved server, specific tool, and its parameter policy
before dispatch. Keep credentials and client handles in host code. Both authorization and the
handler can return promises. Capability schemas describe exact argument tuples and required object
fields without extra fields. Use `'json'` for a deliberately open, still bounded data field.

For external data already in JSON form, use `handleWire` in place of `handle`. It accepts a
trusted handler returning UTF-8 JSON bytes in a `Uint8Array`, checks size before copying, and
validates decoded fields against the same result schema. `handle` remains a convenience for
trusted, plain live JavaScript values. Remote adapters should cap response streams before
buffering them. Either handler can return an explicitly declared `capabilityFailure(code)`.

A successful JSON-compatible return includes `output` bytes. A successful return of guest
`undefined`, including a bare return or fall-through, carries `resultKind: 'undefined'` and no
`output` field. Null is still encoded as JSON `null`. Nested undefined is rejected by output
serialization, JSON.stringify, and capability transport. Test for it or normalize it explicitly
with `??` before crossing those boundaries.

Guest `let x;` initializes to undefined. Use `const` for lexical bindings that cannot be
reassigned, including destructured bindings and `for...of` variables. Guest containers held
by const still follow their ordinary mutation rules. Exact `var` declarations reject with
`UNSUPPORTED_VAR_DECLARATION`.

## Declared ordinary capability failures

Declare exact public error codes and fixed safe messages on a capability. A handler can return
the branded value from `capabilityFailure(code)`. A declaration does not expand which
operations the authorizer permits.

```typescript
import { capabilityFailure } from '@metorial/secure-scripting';

let identityErrorContract = {
  ordinaryErrors: { NO_IDENTITY: 'No linked identity' },
  handle: async () => capabilityFailure('NO_IDENTITY')
};
```

A guest can catch the resulting `ExternalError` and handle its `code`. The output may
contain values extracted from a permitted response, but cannot include an opaque guest error,
class instance, callable, Map, Set, date, or regular expression. Host exceptions, bad
contracts, denied calls, cancellation and expired deadlines terminate the execution.

The parser emits executable format `version: 1` for all supported syntax. The validator
rejects other versions. Recompile any stored executable bytes from source before running
them with the current package. Keep the supervisor and worker image on the same package
version when deploying.

## Independent isolation

Development mode runs a shared child behind a pipe and a supervisor. It has no OS availability or
sandbox guarantees for hostile deployments. Docker mode requires a local trusted Linux Docker
daemon with cgroup v2 and the seccomp default profile. Build the image from this package directory.

```sh
bun run build
docker build --target release -f deploy/Dockerfile -t metorial-secure-script:local .
```

Select `isolation: { mode: 'docker', image: 'metorial-secure-script:local' }`. Use a reviewed
local image pinned by immutable digest in deployment. The adapter resolves it to an image ID,
prohibits pulls during execution, uses no host mounts, and sets a read-only root, no network,
no IPC namespace sharing, no Linux capabilities, non-root UID, no-new-privileges, no container
logs, a one-CPU quota, a 10-minute lifetime CPU budget, a 192 MiB cgroup memory ceiling with no swap,
a 32-process ceiling, a descriptor limit of 64, and core dumps disabled. The worker checks key settings before its
ready handshake. The supervisor drains and replaces the worker before its accumulated busy time
could exhaust the lifetime CPU budget. On a missed cancellation grace period the supervisor terminates the entire
worker and confirms exit. Executions that shared it receive an isolation failure and are eligible
for a fresh request from the caller. Missing controls or an unavailable image fail closed.
Use a trusted daemon and controlled host `PATH`/Docker context. The image must contain no secrets.

Hostile production approval requires the open gates listed in [Verification](VERIFICATION.md).

## Checks

```sh
bun run typecheck
bun run lint
bun run test
bun run test:bun
bun run coverage
bun run coverage:modules
bun run bench
```

Local tests do not require credentials or network. Docker tests run against an existing local
worker and probe image. See Verification for the image settings. Seeded fuzz tests run
1,000 cases per target by default. Set `SECURE_SCRIPTING_FUZZ_CASES=25000` for a longer campaign.
