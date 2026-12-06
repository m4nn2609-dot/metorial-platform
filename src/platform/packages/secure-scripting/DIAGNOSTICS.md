# Secure scripting diagnostics

`execute()` resolves to either `{ ok: true, output, metrics }` or
`{ ok: false, diagnostic, metrics }`. A failed result has no output bytes. The local
`parse()` and `validate()` functions use the same diagnostic shape without execution metrics.
Trusted configuration and encoding APIs such as `createScripting()`, `encodeBundle()`,
`encodeData()` and `serializeProgram()` can throw for invalid API arguments. Standalone
`parse()` and `validate()` also throw a `RangeError` for invalid limit configuration.
Invalid per-run limits returned by `execute()` use `admission` in the `api` phase.

## Fields and coordinates

- `code` is the stable category. `phase` and `catchable` are additive fields generated
  by the current package. Their types allow omission so callers can also handle older
  diagnostic objects. Keep the host and worker on matching builds.
- `phase` identifies where the failure surfaced. `api` covers the trusted execution request or
  policy, `admission` covers source or bundle transport, `lex` covers scanning and decoding,
  `parse` covers grammar, `validation` covers the executable shape or semantics, `link` covers
  the virtual graph and exports, `preparation` covers data modules, `input` covers guest input
  conversion, `runtime` covers interpreter operations, `capability` covers authorization or
  dispatch, `output` covers guest result conversion, and `worker` covers supervisor failures
  and terminal lifecycle events. Cancellation and deadlines can also interrupt an active phase.
- `catchable: true` describes the underlying ordinary guest error. Seeing it in a result means
  the error already left the guest entry point. Preparation rejections, boundary failures and
  fatal errors have `catchable: false`; they bypass guest catch and finally. Guest values with
  fields resembling trusted codes use the ordinary throw protocol.
- `span` uses zero-based UTF-16 offsets with an exclusive end. Empty EOF spans have equal
  start and end. CRLF occupies two units and usually renders as one newline. A tab occupies one
  unit and a supplementary character occupies two. To show one-based line and column, compute
  them from the original source using LF/CRLF and match offsets before expanding tabs for display.
  Limits and metrics that say bytes use UTF-8 bytes.
- `file` is the manifest's canonical virtual path for bundle errors. Internal paths use the display form
  `@scope/library:/file.ms`. Standalone source and
  serialized AST submissions have no virtual file identity. Invalid UTF-8 in a named bundle file
  can have a file without a span. A duplicate simple declaration can span the whole declaration
  because the existing serialized AST represents only that declaration's span.
- `trace` contains up to eight guest call or import sites in innermost-first order. Deep
  propagation preserves the innermost sites and sets `traceTruncated: true`. The primary span still identifies the failing
  operation, token, or throw. Traces can be absent, for example for errors outside a call or
  import, in a retired worker, or at a direct built-in boundary without a guest call site.
  Frames contain only the kind, virtual file when available, and span. They contain no
  native stack, arguments, or return values.
- `message` is intended for display and can change. Detailed diagnostics cap messages at 256
  UTF-16 units, append `...` on truncation, and replace terminal controls, bidi controls and
  malformed UTF-16 with `?`. Guest-thrown objects and messages stay in guest error values.
  Docker attaches its own allowlisted text because worker-controlled text could contain
  privileged data. It revalidates phases, codes, trace size, spans and virtual filenames. Render
  any source excerpts from the original approved source only in an authorized caller context.
  Neither diagnostics nor capability audit events include excerpts by default.

## Stable codes

`UNSUPPORTED_VAR_DECLARATION` is an uncatchable parsing diagnostic. Its span covers exactly
the reserved declaration keyword, including in an internal library. The message recommends
`let` for reassignable bindings and `const` for non-reassignable bindings. A reserved word in a
binding-name position uses ordinary `syntax` instead.

Undefined serialization errors use the boundary's existing code. A known structural path can
include array index segments such as `$[0]` and numbered object entries such as
`$.entries[0]`, where entries use dictionary insertion order. The numeric path avoids echoing
private data keys. A successful top-level undefined return uses the separate result kind and
has no diagnostic.

| Codes                                                     | Meaning and typical phase                                                                                                                                                                         |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `admission`, `input_limit`                                | Rejected request, policy, or bundle in `api` or `admission`; invalid or oversized input bytes in `input`.                                                                                         |
| `syntax`, `representation`, `semantic`                    | Lexing or grammar error, invalid executable bytes or shape, or a program disallowed by independent semantics.                                                                                     |
| `module_link`, `module_reference`                         | Invalid prepared dependency, binding or export; runtime read of an unavailable export.                                                                                                            |
| `undefined_binding`, `permission`                         | Unresolved lexical reference, invalid grant selection, unavailable static capability, denied authorization, or trusted identity rejection. Use the phase to distinguish the error-producing path. |
| `type`, `invalid_operation`                               | Invalid types or unsupported operation, such as a receiver type or division by zero. A `type` at a fatal boundary has `catchable: false`.                                                         |
| `guest_throw`, `json_syntax`, `regex_syntax`              | Uncaught ordinary throw, invalid JSON, or invalid/unsupported regex. JSON preparation is uncatchable, even though guest `JSON.parse` can throw an ordinary error.                                 |
| `fuel`, `memory`, `depth`, `output_limit`                 | Exhausted work, logical storage or count, nesting, or output budgets. Details identify the specific limit when available. Worker termination by itself does not prove memory exhaustion.          |
| `external_limit`, `external_response`, `external_failure` | Capability quota exceeded, invalid capability result, or unexpected handler/transport failure. Declared business errors stay ordinary and use `guest_throw` if they escape uncaught.              |
| `cancelled`, `deadline`, `isolation`                      | Trusted cancellation, elapsed execution or capability deadline, or unavailable/retired isolated worker.                                                                                           |
| `integrity`, `internal`                                   | Interpreter invariant or unexpected host/worker failure. Both are fatal, and unknown native exceptions are sanitized.                                                                             |

Resolution errors retain `module_link` for backwards compatibility. Their additional `reason`
is `missing_target`, `forbidden_target`, `ambiguous_target`, `cyclic_dependency`, or
`unavailable_internal`.
`ambiguous_target` suggests an exact filename. Other linking faults, including unresolved
exports, can have no reason.

## Examples

| Source or event                                                                  | Diagnostic                                                                                                                       |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `let x = 1`                                                                      | `syntax`, `parse`, `catchable: false`, span `[9, 9)`. The message identifies the missing semicolon.                              |
| `return missingName;`                                                            | `undefined_binding`, `validation`, `catchable: false`, span `[7, 18)`.                                                           |
| Two code targets match an extensionless import                                   | `module_link`, `link`, reason `ambiguous_target`, importer and import span.                                                      |
| `return 1 + "a";`                                                                | `type`, `runtime`, `catchable: true`, span `[7, 14)`. In development the message identifies both operand types and the operator. |
| An authorized script invokes a capability whose host authorizer denies this call | `permission`, `capability`, `catchable: false` at the call site.                                                                 |
| Unknown worker death                                                             | `isolation`, `worker`, `catchable: false`. There is no inferred cause or source span.                                            |
