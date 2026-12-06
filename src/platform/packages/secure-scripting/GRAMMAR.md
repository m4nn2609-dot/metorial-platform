# Secure scripting grammar

Quoted words and punctuation are terminals. Braces and brackets outside quotes mean repetition
and optionality. Whitespace and comments can separate tokens. Simple statements require a
semicolon, and `else if` attaches explicitly to the previous condition.

```ebnf
Program        = { Statement }, EOF ;
Statement      = Block | Declaration, ";" | Expression, ";" | Class
               | "return", [ Expression ], ";" | "throw", Expression, ";"
               | "break", ";" | "continue", ";"
               | If | While | DoWhile | For | Switch | Try ;
Block          = "{", { Statement }, "}" ;
Declaration    = ("let" | "const"), BindPattern, "=", Expression | "let", Name ;
If             = "if", Condition, Block, [ "else", (Block | If) ] ;
While          = "while", Condition, Block ;
DoWhile        = "do", Block, "while", Condition, ";" ;
For            = "for", "(", ForClause, ")", Block ;
ForClause      = ("let" | "const"), BindPattern, "of", Expression
               | [ Declaration | Expression ], ";", [ Expression ], ";", [ Expression ] ;
Condition      = "(", Expression, ")" ;
Switch         = "switch", Condition, "{", { Clause }, "}" ;
Clause         = ("case", Expression | "default"), ":", { Statement } ;
Try            = "try", Block, (Catch, [ "finally", Block ] | "finally", Block) ;
Catch          = "catch", [ "(", Name, ")" ], Block ;
Class          = "class", Name, [ "extends", Name ], "{", { Member }, "}" ;
Member         = [ "#" ], Word, [ "=", Expression ], ";"
               | [ "static" ], Word, Parameters, Block
               | ("get" | "set"), Word, Parameters, Block ;

Expression     = Arrow | Assignment ;
Arrow          = (Name | Parameters), "=>", (Block | Expression) ;
Parameters     = "(", [ Parameter, { ",", Parameter } ], ")" ;
Parameter      = BindPattern, [ "=", Expression ] | "...", BindPattern ;
Assignment     = Conditional, [ AssignOp, Expression ]
               | MatchPattern, "=", Expression ;
AssignOp       = "=" | "+=" | "-=" | "*=" | "/=" | "%=" | "??=" | "&&=" | "||=" ;
Conditional    = Short, [ "?", Expression, ":", Expression ] ;
Short          = And, { "||", And } | Equality, { "??", Equality } ;
And            = Equality, { "&&", Equality } ;
Equality       = Relation, { ("==" | "!=" | "===" | "!=="), Relation } ;
Relation       = Addition, { ("<" | "<=" | ">" | ">=" | "instanceof"), Addition } ;
Addition       = Product, { ("+" | "-"), Product } ;
Product        = Prefix, { ("*" | "/" | "%"), Prefix } ;
Prefix         = ("-" | "!" | "typeof" | "++" | "--"), Prefix | Postfix ;
Postfix        = Primary, { Segment }, [ "++" | "--" ] ;
Segment        = ( "." | "?." ), [ "#" ], Word
               | [ "?." ], "[", Expression, "]" | [ "?." ], Arguments ;
Arguments      = "(", [ SpreadItem, { ",", SpreadItem } ], ")" ;
Primary        = Name | "this" | "super" | "new", Name, Arguments
               | Literal | Array | Object | "(", Expression, ")" ;
Literal        = "null" | "undefined" | "true" | "false" | Number | String | Template | Regex ;
Array          = "[", [ SpreadItem, { ",", SpreadItem }, [ "," ] ], "]" ;
SpreadItem     = [ "..." ], Expression ;
Object         = "{", [ Entry, { ",", Entry }, [ "," ] ], "}" ;
Entry          = Key, ":", Expression | Name | "...", Expression ;
Key            = Word | String | "[", Expression, "]" ;

BindPattern    = Pattern using Name at leaves ;
MatchPattern   = ArrayPattern | ObjectPattern using Lvalue at leaves ;
Pattern        = Leaf | ArrayPattern | ObjectPattern ;
ArrayPattern   = "[", [ { [ PatternItem ], "," }, (PatternItem | "...", Pattern) ], [ "," ], "]" ;
ObjectPattern  = "{", [ [ ObjectItem, { ",", ObjectItem }, [ "," ] ],
                         [ "...", Pattern ] ], "}" ;
ObjectItem     = Key, ":", PatternItem | Name, [ "=", Expression ] ;
PatternItem    = Pattern, [ "=", Expression ] ;
Lvalue         = Name | MemberSelection ;
Word           = LetterOrMark, { LetterOrMark | Digit } ;
LetterOrMark   = "A"… "Z" | "a"… "z" | "_" | "$" ;
Digit          = "0"… "9" ;
NonZero        = "1"… "9" ;
Number         = ("0" | NonZero, { Digit }), [ ".", Digit, { Digit } ],
                 [ ("e" | "E"), [ "+" | "-" ], Digit, { Digit } ] ;
```

The parser and validator enforce the context restrictions below.

- Rest is final and has no default. Parameters and arguments use commas between entries. Array
  patterns may skip elements with commas. Object shorthand requires an ordinary identifier.
  Computed keys evaluate to strings. Lvalues are identifiers and nonoptional member selections,
  including lexical private fields. Destructuring is available for declaration, assignment,
  parameters and `for...of`. Assignment and conditional expressions associate to the right,
  binary operators to the left. Parenthesize any mixing of `??` and `&&`/`||`.
- A simple `let` may omit its initializer. Destructuring and ordinary `const` declarations
  require an initializer. The loop supplies the initial value for each declaration in a
  `for...of` header. The language permits one declarator per declaration. Reassigning an
  immutable binding fails semantic validation, including in an unreachable branch.
- An exact `var` in a declaration position produces `UNSUPPORTED_VAR_DECLARATION` at that token.
  Keyword spelling is available for property names where the grammar permits it; binding
  names and shorthand still follow the reserved-word rule.
- At statement start `{` opens a block. Parenthesize an object-literal expression or object
  destructuring assignment in that position. Parenthesize an arrow whose expression body is an
  object. Empty statements, tagged templates, implicit semicolons and exponentiation are outside
  the grammar.
- `switch` permits one default and shares one scope across all case bodies. `break` may exit a
  switch or a loop. `continue` skips switches and targets a loop in the same function.
- `this` and `super` require lexical class context. `super()` is available only in the body
  of an explicit derived constructor. `super.member` is available to derived methods, accessors,
  field initialization and constructors under the receiver initialization rules. Class fields
  have no static form. Class methods use a fixed name and body. Private fields use `#` followed
  by a word. Static accessors, private methods and dynamic base expressions are outside the grammar.
- `Name` excludes reserved words. `input`, standard library roots and every granted capability
  root are additionally reserved as binding names. Member and object data keys may use keyword
  spellings. Static capability calls use an exact granted name or dotted path. Computed and
  optional paths do not grant capability access.

```text
Buffer Function Infinity NaN Promise Proxy Reflect async await break case catch
class const continue debugger default delete do else eval export extends false
finally for function globalThis if import in instanceof let new null of process
require return super switch this throw true try typeof undefined var void while
window with yield
```

## Lexical rules

Source bytes require well-formed UTF-8. JavaScript string inputs must represent Unicode scalars
through well-formed UTF-16. Whitespace is ASCII space, tab, LF or CR. Line comments end at LF,
CR or EOF. Block comments end at the first closing delimiter. No byte-order mark is recognized
at source start. Diagnostic spans count half-open UTF-16 code units within the decoded source.

Single- and double-quoted strings support escaped quotes, backslash, slash, control escapes
`\b \f \n \r \t` and four-digit `\uXXXX`. An escaped high surrogate requires an immediately
following escaped low surrogate. Literal strings reject raw control characters and U+2028/U+2029.
Templates use backticks and interpolate a grammar expression between `${` and `}`. They also
support escaped dollar signs and backticks, raw line breaks and nested templates. Each decoded
chunk is length checked and the final string is bounded by the runtime string limit.

A regex literal starts at slash in an expression-start token context. The scanner recognizes
comments before interpreting slash, follows escapes and character classes up to the closing slash,
and consumes adjacent ASCII word characters as flags. After an expression-ending token such as a
literal, identifier, closing argument/group bracket or postfix update, slash is division. Opening
delimiters, separators, operators and expression-introducing keywords allow a regex literal.
Regex after an ambiguous closing brace can be parenthesized. The scanner produces pattern bytes
and flags. It performs no engine work. Pattern admission and matching are defined in
[the library reference](STDLIB.md).

Numeric literals require digits on both sides of a decimal point. Leading zeros, non-finite
values and identifier suffixes are errors. Signs in unary expressions are evaluated separately.
Operators use longest supported token first. Qualified property names and complete identifiers
are scanned before keyword interpretation.

## Frontend and executable format

A bounded token pass pairs delimiters for constant-time lookup of a candidate arrow or
destructuring prefix. Recursive descent handles statements, and precedence climbing handles
expressions. A second bounded lookahead recognizes the plain named arrow declaration form. Expression nesting, AST depth and node counts are independent,
so deeply left-associated postfix or binary trees cannot bypass parser stack bounds.

The parser emits a single executable format, identified by `version: 1`, for the full
grammar. A simple `let x;` lowers to an explicit undefined node using the binding's span.
Unknown versions fail closed. Every accepted version must have an explicit schema. The v1
validator checks all nested fields, list roles, operator families, required spans, optional
chain boundaries, source size and trees before semantic traversal. All accepted structural
records and arrays are frozen. The trusted parse-and-execute path uses the same structural
and semantic rules as byte-decoded ASTs. Guest objects, handlers, prototypes and native closures
are outside this executable contract.

## Modules

A source bundle enables a format selected by the virtual path suffix. The standalone parser
does not enable these productions. The top-level module grammar adds these declarations to the
ordinary statement list for `.ms`, `.js` and `.mjs`.

```ebnf
import       = "import" (string | importClause "from" string) ";" ;
importClause = binding ["," (namedImports | namespace)] | namedImports | namespace ;
namedImports = "{" [importName {"," importName} [","]] "}" ;
importName   = name ["as" binding] ;
namespace    = "*" "as" binding ;
export       = "export" (declaration | classDeclaration
                         | "default" (expression ";" | classDeclaration)
                         | "{" [exportName {"," exportName} [","]] "}" ["from" string] ";"
                         | "*" ["as" name] "from" string ";") ;
exportName   = name ["as" name] ;
```

In `.cjs`, the expression grammar additionally permits `"require" "(" string ")"` as a
direct literal call and `module.exports` as a special member reference and assignment target.
The call accepts literal relative or exact host-registered names. ES declarations are unavailable in `.cjs`.
Module specifiers use ordinary quoted strings. The lexer still accepts the same guest comments,
escapes, identifiers, and literals. See the [module reference](MODULES.md) for static linking,
binding rules and examples.

JSON and UTF-8 text files use the same static import and require productions. Their only
export is `default`. See [Virtual modules](MODULES.md) for filename and encoding rules.
