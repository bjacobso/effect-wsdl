# Alpha implementation decisions

## XML parser

`src/xml.ts` implements an owned, zero-dependency XML 1.0 + Namespaces 1.0 parser so `effect-wsdl` has zero runtime dependencies beyond its Effect peer dependency. The iterative parser preserves child order, tracks 1-based line and column locations, enforces `maxDepth` without JS call-stack recursion, normalizes CR/CRLF line endings, validates XML 1.0 character ranges and names, and maintains a full Namespaces 1.0 scope stack (including built-in `xml`/`xmlns` rules, default namespace reset, and expanded-name attribute uniqueness).

DTDs (`<!DOCTYPE`), entity declarations (`<!ENTITY`), custom entity references, non-XML-1.0 declarations, and non-UTF-8 encodings are rejected unconditionally. Source and response adapters bound bytes before constructing trees. Permissive XML-to-object conversion complicates namespace identity and ordered sequences. This parser is a strict well-formedness and namespace parser, not a general XSD validator.

## Effect and schemas

Target Effect 3.22.2 / platform 0.97.2. Consumer tests compile with TypeScript 5.9.3 under strict settings. Public operations return Effects and never run them internally. CLI/example application boundaries run Effects explicitly.

Generated types are static declarations. Effect `Schema.declare` validators delegate to XML value validation so recursive types and wire restrictions share one implementation. They do not expose structural ASTs for JSON Schema derivation. Decimal enumerations use `string` statically because multiple lexical strings represent one numeric value; runtime validation compares without floating-point conversion. Date/time values preserve lexical strings. `xs:float` decoding applies binary32 rounding.

## Placeholder addresses

Some vendors publish `location="Orders"` because the real URL depends on the customer. An address without a URI scheme loads with `endpointRequired: true`, and `endpoint` keeps the published text. It is not resolved against the WSDL's own URL: that would invent an address and could send credentials to the documentation host. An address that has a scheme but is malformed, is not HTTP(S), or embeds credentials still rejects the port.

Generated `make` and `layer` then require `endpoint` in their types. Without one, `makeClient` and `makeHttpApi` fail with `ClientConstructionError`, and a generated client called from untyped code fails with `InputValidationError`; no request is sent. `generate` accepts a default endpoint. `load` has no such option, because the contract should report what was published.

## Absent soapAction

WSDL 1.1 §3.4 says `soapAction` is required for HTTP, but its schema makes the attribute optional, and WS-I Basic Profile 1.1 R2745 defines the absent case: send a quoted empty `SOAPAction`. We follow the profile. SOAP 1.2 omits the `action` parameter. The server accepts any action for an operation that declares none, since the profile (R1127) forbids relying on the header; a declared action must still match when a nonempty one is sent.

## Faults declared without a binding

A portType fault may lack a `soap:fault`. Basic Profile 1.1 only recommends binding every known fault (R2740) and permits undescribed details on the wire (R2742), so the declaration is kept and marked `unbound`. Its detail decodes to the declared type. If the detail does not match, the result is `UnknownFault` rather than a decode error, because the contract never fixed that fault's wire format. Dropping the fault would have hidden a documented failure from the generated types. Duplicate faults, and bindings for undeclared faults, are still rejected.

## Nested choices

A choice nested in a sequence is normalized to the element combinations it permits (`Type.choices`). Compositors occur at most once and local names are unique within a type, so document order is the only valid wire order and each combination is identified by the elements present. The codec, generated schemas, and JSON reflection enforce the same combinations. Exactly one branch must be present, except that a choice also permits none when it, or one whole branch, is optional, as XSD specifies.

Generated types are unions whose excluded members are `?: never`. Members absent from the chosen branch are omitted, including repeated ones; outside a choice, repeated elements remain `[]`. JSON Schema expresses the rule with `anyOf`, `required`, and `not`. More than 256 combinations in one type is an explicit diagnostic, because TypeScript multiplies independent unions. Repeated compositors and restriction of content with nested choices remain unsupported.

## Unsupported operations

Types are resolved per operation, so an unsupported construct disables only the operations that reach it. Consumers stay strict by default: a port with any unsupported operation is rejected unless the caller names operations or sets `skipUnsupported`. An operation missing from a generated client should be a choice, not a surprise. Problems outside an operation, such as the transport or an overloaded name, still disable the port.

`xs:any` remains unsupported. Representing it needs a public type for arbitrary XML and rules for `processContents`.

## Generated mocks

Mocks live in a generated `testing.ts` and the `effect-wsdl/testing` subpath, so importing the client never loads the SOAP server. They rebuild a contract from the emitted metadata and reuse `makeSoapServer`'s implementation. Mock faults include the reason a handler failed. `makeSoapServer` never does, since the reason can quote payload data.

An unmocked operation returns a SOAP fault rather than a defect, so it behaves the same in memory and over HTTP. Samples come from the wire metadata, not from Schema's arbitrary generation: they are deterministic, minimal, and checked by the codec, and they fail explicitly for pattern facets.

## HTTP reflection

The HTTP bridge separately constructs structural JSON schemas from the resolved model. Its native client still shares the XML validators above. Explicit JSON conversion preserves bigint, binary, and non-finite values. Reflection uses the platform's public HttpApi APIs; the dynamic registration boundary has one documented type assertion because TypeScript cannot track a runtime list of endpoint names. See [REST.md](./REST.md) for the mapping and hosting contract.

## Source loading

Local paths are checked after symlink resolution against explicit roots. Remote loading requires exact host/port entries. DNS results are validated, then the connection uses a pinned lookup and no shared socket pool. Redirects and URL credentials are rejected. Private-address opt-in still requires a host allowlist. Every import is checked. Custom `ResourceLoader` implementations own their resource policy; library graph budgets still apply.

The Node adapter assumes local filesystem ownership is trusted during a load; it is not a sandbox against another process actively replacing directories between system calls. Humans should not edit the output directory while generation runs.

## Output recovery

Stage complete output in a sibling directory; move the previous directory into an exclusive sibling lock, then move the stage into place. A failed replacement restores the backup. A hard process kill can leave a lock and backup requiring manual recovery. Unowned files in the dedicated output directory cause generation to fail.

## Alpha restrictions

- Published as an explicit `alpha` prerelease (`effect-wsdl@alpha`).
- Node.js is the validated runtime; browser/Bun/Deno support remains untested.
- `UnknownFault` is reserved as the generic fault discriminator.
- Nil maps to `null`, so nil instances carrying attributes cannot be represented. Nillable elements with required attributes fail generation.
- Element-property collisions fail rather than overwrite data.
- Schema exports use positional operation names. Adding/reordering operations can rename these exports.
- Platform HTTP tracing is suppressed; payload-safe custom observability is left to applications.
- This is a supported-profile compiler, not full WSDL/XSD conformance certification. Add fixtures before widening compatibility claims.
