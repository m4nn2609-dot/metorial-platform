# Standard library

Only the operations below are registered. Dotted namespace calls are static interpreter
operations. Receiver methods can use a dotted name or a string key in a direct call. Native
callbacks, namespace objects, iterators and reflection are outside the value model. Arguments
and return values are guest values. Brackets in the signatures indicate omitted arguments.
Supplying null never means omission. For genuine default parameters, explicit undefined
selects the same default as omission. This includes slice/substring bounds, splice count,
join separator, search start/end, padding fill, sort comparator, parseInt radix, regex
flags, error message/code and Map/Set initializer. `reduce(fn, undefined)` instead has a
supplied initial accumulator. Required numeric, string and callable parameters retain
their type contracts.

## Arrays

| Signature                                                 | Result and mutation                                                                                                                                                                                                        |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `a.length`, `a.at(index)`                                 | Length or indexed element. `at` accepts a negative offset from the end and returns undefined outside range. Bracket reads accept only nonnegative safe integers and return undefined past the end.                         |
| `a.push(...values)`, `a.unshift(...values)`               | Append or prepend values and return the new length. Zero arguments leaves the array unchanged.                                                                                                                             |
| `a.pop()`, `a.shift()`                                    | Remove and return the final or first value, or undefined if empty.                                                                                                                                                         |
| `a.slice([start[, end]])`                                 | Shallow copy of the selected half-open range. Negative indices count from the end and endpoints are clamped.                                                                                                               |
| `a.splice(start[, count[, ...values]])`                   | Return the removed range and replace it atomically. Omitted count removes through the end. Count and indices are safe integers. Negative count removes zero.                                                               |
| `a.concat(...arrays)`                                     | Shallow concatenation. Each supplied argument is an array.                                                                                                                                                                 |
| `a.reverse()`                                             | Reverse in place and return the receiver.                                                                                                                                                                                  |
| `a.join([separator])`                                     | Join primitive values using explicit primitive string formatting. The default separator is comma.                                                                                                                          |
| `a.includes(value[, start])`, `a.indexOf(value[, start])` | Use strict equality and a clamped, potentially negative start. `indexOf` returns -1 when absent.                                                                                                                           |
| `a.find(fn)`, `a.findIndex(fn)`                           | Stop at the first true result. Return undefined or -1 when absent.                                                                                                                                                         |
| `a.map(fn)`, `a.filter(fn)`, `a.forEach(fn)`              | Result array, filtered array, or undefined. Filtering requires a boolean.                                                                                                                                                  |
| `a.some(fn)`, `a.every(fn)`                               | Boolean predicate, with short circuit. Empty input yields false and true respectively.                                                                                                                                     |
| `a.reduce(fn[, initial])`                                 | Call with accumulator and element. Without an initial value, use the first element and reject empty input.                                                                                                                 |
| `a.sort([compare])`                                       | Stable, in-place merge sort. A comparator receives left and right and returns a finite number. Without a comparator, sorting accepts homogeneous numbers, strings, booleans, nulls or undefined values in ascending order. |

Callbacks other than reducer and comparator receive exactly one element. Traversal snapshots
the initial element references. Changes through aliases remain visible, and modifications to
the source array do not extend the snapshot. Sort holds two metered buffers, commits only
after success, and rejects recursive sorting of the same array and comparator mutation of its
target. Side effects of the comparator itself remain observable. An inconsistent comparator
produces the deterministic result of the specified merge procedure. A callback can suspend
or throw through the ordinary interpreter. Traversal charges each element and callback.
Sort uses bounded O(n log n) comparisons and O(n) scratch slots. Mutation validates graph
edges before commit and charges copying, shifts and storage growth.

## Strings

| Signature                                                                               | Result                                                                                                                                                                                                                                        |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `s.length`, `s.at(index)`, `s.charAt(index)`                                            | UTF-16 length. Indices use UTF-16 offsets. At a scalar start, return the whole scalar. A trailing surrogate position is a range error. `at` accepts negative indices and returns undefined when outside; `charAt` returns empty text outside. |
| `s.slice([start[, end]])`, `s.substring([start[, end]])`                                | Slice accepts negative offsets. Substring clamps to zero and swaps inverted endpoints. Both reject ranges that split a scalar.                                                                                                                |
| `s.indexOf(text[, start])`, `s.lastIndexOf(text[, start])`, `s.includes(text[, start])` | Literal search with UTF-16 offsets. Return -1 on absence for the index methods.                                                                                                                                                               |
| `s.startsWith(text[, start])`, `s.endsWith(text[, end])`                                | Literal boundary tests. Offsets clamp to the string range.                                                                                                                                                                                    |
| `s.trim()`, `s.trimStart()`, `s.trimEnd()`                                              | Trim ECMAScript whitespace.                                                                                                                                                                                                                   |
| `s.toLowerCase()`, `s.toUpperCase()`                                                    | Use deterministic Unicode default case conversion without locale.                                                                                                                                                                             |
| `s.repeat(count)`, `s.padStart(width[, fill])`, `s.padEnd(width[, fill])`               | Safe-integer count or UTF-16 width, space as the default fill. Reject negative repeat counts and padding that splits a Unicode scalar.                                                                                                        |
| `s.split(delimiter)`                                                                    | Split on literal text or a regex. Empty literal delimiter splits into whole scalars.                                                                                                                                                          |
| `s.replace(search, replacement)`, `s.replaceAll(search, replacement)`                   | For literal search, insert replacement verbatim. Empty literal search visits scalar boundaries, including the end. Regex behavior is below.                                                                                                   |
| `s.match(regex)`, `s.matchAll(regex)`                                                   | Search with an opaque regex. Return bounded data as described below.                                                                                                                                                                          |

Literal search charges at each candidate and comparison. Its worst case is O(haystack length
× needle length) and remaining fuel can abort it before the complete search. Builders reserve
before each retained chunk and before joining, and preflight literal repeat and padding. Case
conversion measures default mappings by scalar before delegating the full transformation.
The contextual Final Sigma changes content with the same byte and code-unit length.

## Data, numbers and encoding

- `Object.keys(object)`, `Object.values(object)`, and `Object.entries(object)` return a fresh
  shallow array in dictionary insertion order. `Object.fromEntries(pairs)` reads two-element
  arrays with string keys, with later entries replacing earlier values in the original slot.
  `Object.hasOwn(object, key)` checks an exact string key. The entire group accepts plain
  dictionaries and never dispatches class accessors.
- `Math.abs(n)`, `round(n)`, `floor(n)`, `ceil(n)`, `trunc(n)`, `sqrt(n)`, `sign(n)`,
  `pow(base, exponent)`, `min(...numbers)` and `max(...numbers)` use finite binary64.
  Min and max require at least one argument. Invalid domains and non-finite results are ordinary
  errors. `Math.PI` and `Math.E` are read-only constants.
- `Number.isFinite(value)`, `Number.isInteger(value)` and `Number.isSafeInteger(value)`
  return false for nonnumbers. `Number.parseInt(text[, radix])` accepts a sign, surrounding
  ECMAScript whitespace and all-valid digits for radix 2–36, default 10. It accepts no prefix
  or trailing junk. `Number.parseFloat(text)` requires a complete signed decimal with optional
  exponent, after trimming. Both reject non-finite results and normalize negative zero.
- `String(value)`, `Number(value)` and `Boolean(value)` accept only primitives. String formats
  undefined, null, booleans and numbers deterministically. Number parses a string as above, maps true to 1,
  false/null to 0, preserves numbers, and rejects undefined. Boolean maps undefined, null, false, zero and empty string to
  false. These explicit conversions do not change conditional semantics.
- `JSON.parse(text)` produces detached ordinary guest values. It rejects duplicate decoded
  keys, malformed Unicode, invalid numbers and out-of-policy sizes. `JSON.stringify(value)`
  rejects undefined at any data position and accepts only plain data and expands aliases under byte, item, depth, fuel and memory budgets.
  Neither operation calls guest code. The bounded native operations are per-string escape
  handling, UTF-8 conversion and final joining after checked incremental construction.
- `Encoding.utf8Encode(text)`, `base64Decode(text)` and `hexDecode(text)` produce dense byte
  arrays. `Encoding.utf8Decode(bytes)`, `base64Encode(bytes)`, and `hexEncode(bytes)`
  produce text. A byte is an integer 0–255. UTF-8 is strict and preserves a BOM as a scalar.
  Base64 uses the padded standard alphabet with canonical padding bits. Hex accepts either
  case and emits lower case. `Encoding.urlEncode(text)` and `urlDecode(text)` operate on a URL
  component using ECMAScript percent encoding, without treating plus as space. Malformed input
  is an ordinary error. Size and fuel budgets are fatal.
- `btoa(binary)` encodes a Latin-1 binary string (code points U+0000 through U+00FF) as padded
  Base64. `atob(text)` decodes the standard Base64 alphabet to a Latin-1 binary string. It ignores
  ASCII whitespace (tab, LF, FF, CR, and space), accepts omitted padding and discards unused
  trailing bits. Both calls require exactly one string argument. Malformed input is an ordinary
  error. Fuel, allocation and UTF-8 string byte limits apply.
- `new Date(epochOrText)` accepts safe integer UTC epoch milliseconds or a valid UTC timestamp
  spelled `YYYY-MM-DDTHH:mm:ss[.sss]Z` in years 0000–9999. Methods are `timestamp()`,
  `toISOString()`, and `addMilliseconds(n)`, which returns a new date. Explicit Gregorian
  date validation includes round-tripping against the UTC formatter.
- `new Map([pairs])` accepts two-element arrays with primitive keys. `size`, `set(key, value)`,
  `get(key)`, `has(key)`, `delete(key)`, `clear()`, `keys()`, `values()`, and `entries()`
  are available. Set updates retain insertion slot and return the receiver. Missing get is undefined,
  delete reports whether a key existed, clear returns undefined, and enumeration is a detached shallow
  array. `new Set([array])` accepts primitive members. `size`, `add(value)`, `has(value)`,
  `delete(value)`, `clear()`, and `values()` behave analogously. Capacities reuse the array
  limit. Lookups scan in insertion order, charging each candidate and string comparison.
  Map values participate in the ordinary acyclic data graph. Sets only hold primitives. Map keys and Set members may include undefined.
- Guest error constructors accept optional message and code strings. See the [error
  taxonomy](DESIGN.md#exceptions-and-capability-failures) for properties and boundary handling.

## Regular expressions

Use `/pattern/flags` or `new RegExp(pattern[, flags])`. Both go through the same bounded
preflight and use the exact pinned RE2-WASM binding. Allowed flags are `gimsu` without
duplicates. Flags are returned in that order and Unicode is always enabled. Regex values
are immutable. `source` and `flags` are read-only, `test(text)` returns a boolean, and
`exec(text)` returns a record or null. Each starts from the beginning. There is no
`lastIndex`.

The subset includes literals, character classes/ranges, captures and noncapturing groups,
alternation, recognized escapes including Unicode scalar and class escapes, greedy/lazy
quantifiers, repetitions and anchors. Named groups use `(?<name>...)` or `(?P<name>...)`.
Names are ASCII, up to 32 characters, and cannot start with a digit. Lookaround,
backreferences, recursion, inline guest flags, named backreferences and unsupported
escapes produce ordinary SyntaxError. State/depth/size/attempt caps are fatal. Regex
shape follows RE2 semantics, including capture behavior inside alternative repetitions.

- An exec record is `{ match, index, captures, groups }`. Index is a UTF-16 offset.
  Captures exclude the whole match and use undefined for unmatched optional groups. A subset
  of the same captures appears in the named groups dictionary.
- String `match` returns the exec form for a nonglobal regex, or matched strings for a
  global regex. It returns null on absence. `matchAll` requires `g` and returns an array of
  exec records, with an empty array on absence.
- Regex split visits matches regardless of `g`, includes captures, represents unmatched captures as undefined, and omits synthetic
  zero-width splits at the current position and the end. An empty input split by a
  matching zero-width pattern produces an empty array.
- Regex replacement supports capture references `$1` through `$nn`, `$<name>`, `$&` and
  `$$`. An unmatched but valid capture inserts empty text. Unrecognized references are
  literal text. Replace uses one match unless `g` is set; replaceAll requires `g`.
  Replacement callbacks are outside this release.
- Zero-width global matches advance one whole Unicode scalar, with the final boundary
  visited at most once. Every repeated search spends the per-execution scan, search and
  match budgets, even when it fails. Results and strings have independent byte limits.

On each permitted search the cost is `8 + inputBytes + ceil((states+1)*(inputBytes+1)/16)`
before calling the binding, plus input mapping, wrapper output and guest record charges.
Compilation charges `8 + 4*patternBytes + 8*states` after preflight. Preflight recognizes
lexical constructs and costs quantified atoms multiplicatively before compilation.
These logical estimates are a policy, independent of the worker's actual CPU and heap.
See [Verification](VERIFICATION.md) for audited artifacts and the deployment limits.
