# Changelog

## 0.3.0

### Minor Changes

- 1868fe2: Support patterns common in large enterprise WSDLs, and generate typed in-memory mocks.

  - Load WSDLs whose address is a placeholder. Generated clients then require `endpoint`; `generate` accepts an `endpoint` option (`--endpoint`).
  - Accept an absent `soapAction`, sent as `SOAPAction: ""` (SOAP 1.1) or omitted (SOAP 1.2).
  - Keep portType faults that have no binding, marked `unbound`. Their details decode when they match and otherwise become `UnknownFault`.
  - Support `xs:choice` nested in `xs:sequence` (and the reverse), extension of choice content, and responses with an empty SOAP Body.
  - Report unsupported constructs per operation. Diagnostics carry `operation`, and `operations` / `skipUnsupported` (`--operation`, `--skip-unsupported`) select what to generate, call, or serve. Generation still fails by default when any selected operation is unsupported.
  - Emit `testing.ts` with a typed `<Client>Mock`, and add the `effect-wsdl/testing` subpath with `declaredFault` and `makeRuntimeMock`.

- b18912f: Support `xs:any` wildcards as untyped XML trees.

  - A type whose sequence ends with a `lax` or `skip` wildcard has a `$any: ReadonlyArray<XmlAny.Element>` property. Occurrence bounds and `namespace` constraints are enforced when encoding and decoding.
  - `effect-wsdl/runtime` exports the `XmlAny` module. Build elements with `XmlAny.element`, `XmlAny.namespace`, or the `XmlAny.xml` template; parse with `XmlAny.parse`; read with `child`, `children`, `text`, and `attribute`; serialize with `XmlAny.toString`. It also exports `XmlParseError`.
  - Clients, servers, mocks, and the JSON HTTP API all carry the content, in document order.
  - `strict` wildcards (the XSD default), wildcards inside a choice or before other content, and `xs:anyAttribute` remain unsupported, with specific diagnostics.

  Operations that were unsupported only because of such a wildcard are now generated, so `--skip-unsupported` output can gain operations.

### Patch Changes

- e850bac: Use `effect/crypto` (`Digest`, `SecureRandom`) and `effect/encoding` (`Base64`) in `load` and `wsseUsernameToken`.

## 0.2.0

### Minor Changes

- 8ec2e91: Make root `effect-wsdl` 100% browser-safe by using Web Crypto (`crypto.subtle`) and `TextEncoder` in `load`/`memoryLoader`, and move Node-specific `nodeLoader` and `sourceRoot` into the new `effect-wsdl/node` subpath export.

## 0.1.0

### Minor Changes

- 46b3b0f: Migrate to Effect 4.2.0 and deliver Waves 1–3 of the roadmap:

  - **Effect 4.2.0 migration**: Update library, runtime, CLI, `effect-wsdl/http-api`, and generated clients to Effect 4.2.0, emitting `Context.Service` client services (`OrdersClient`, `OrdersClient.layer`, `OrdersClient.make`) and structural Effect Schemas.
  - **Wave 1 (DX & Runtime)**: Add `runtime-dx` configuration (`timeout`, `Redacted`/effectful `headers`, per-call `InvokeOptions`, rich error causes, payload-safe metrics & tracing spans), readable operation schema names, `effect-wsdl serve` and `generate --watch`, source-excerpt CLI diagnostics, 20 new XSD primitives, and all 11 XSD restriction facets.
  - **Wave 2 (Enterprise XSD 1.0 & SOAP 1.2)**: Add `xs:complexContent`, `xs:simpleContent`, `xs:choice`, `xs:all`, SOAP 1.2 bindings (`application/soap+xml`), typed and raw SOAP headers, `wsseUsernameToken` WS-Security helper, and one-way operations.
  - **Wave 3 (Portable SOAP Server & Zero Runtime Deps)**: Add `effect-wsdl/server` subpath export (`makeSoapServer`, `SoapServerFault`, `soapResponse`, `handleWebRequest`, `httpApp`, in-memory `toHttpClientLayer()`), replace `saxes` with an owned zero-dependency XML 1.0 + Namespaces 1.0 parser, and expand the conformance suite to 284 demonstrated cases.

## 0.2.0-alpha.0 — unreleased

### Effect 4.2.0

- Migrate the library, runtime, CLI, HttpApi bridge, and generated clients to Effect 4.2.0.
- Emit Effect 4 `Context.Service` client services (`yield* OrdersClient`, `OrdersClient.layer`, `OrdersClient.make`) and structural Effect 4 schemas.

### Wave 1 — Developer Experience & Runtime

- Emit readable operation schema names (`GetOrderInput`, `GetOrderOutput`, `GetOrderFault`) alongside legacy aliases.
- Add Effect-native runtime configuration (`timeout: Duration.Input`, `Redacted` and effectful `headers`), per-call `InvokeOptions`, rich error causes, and payload-safe observability (`soapRequestsTotal`, `soapFaultsTotal`, `soapDurationMs`, and tracing spans).
- Add `effect-wsdl serve` CLI command, `generate --watch`, and source-excerpt CLI diagnostics with line/column pointers.

### Wave 2 — Enterprise XSD 1.0, SOAP 1.2 & Conformance

- Add SOAP 1.2 binding, `application/soap+xml` envelope/fault support, one-way operations, typed and raw SOAP headers (`soapHeaders`, `typedSoapHeader`, `rawSoapHeader`, `mustUnderstand`), and WS-Security `UsernameToken` helper (`wsseUsernameToken`).
- Expand XSD 1.0 support to 38 built-in primitives, all 11 restriction facets (`length`, `minLength`, `maxLength`, `pattern`, `whiteSpace`, `minInclusive`, `maxInclusive`, `minExclusive`, `maxExclusive`, `totalDigits`, `fractionDigits`), `xs:choice`, `xs:all`, `xs:simpleContent`, `xs:complexContent` extension/restriction, nested `xs:sequence`, `xs:attribute ref`, `default`/`fixed` values, and WSDL/XSD `<documentation>` propagation to JSDoc and OpenAPI.
- Graduate all 40 `accepted-unverified` conformance cases with behavioral verification and make upstream W3C topology checks schema-aware for `xs:all` element order and materialized `default` attributes (284 demonstrated, 0 accepted-unverified, 0 invalid-accepted, 2 remaining failures).

### Wave 3 — Portable SOAP Server & Zero Runtime Dependencies

- Add `effect-wsdl/server` subpath export (`makeSoapServer`, `SoapServerFault`, `soapResponse`, `handleWebRequest`, `httpApp`, and in-memory `toHttpClientLayer()`) for portable SOAP 1.1 & 1.2 servers and zero-network client testing.
- Remove all runtime dependencies by replacing `saxes` with an owned XML 1.0 + Namespaces 1.0 parser (`effect` is the only peer dependency).

## 0.1.0-alpha.0 — 2026-12-02

- Add an offline compatibility/gap catalog, adapted W3C databinding examples, Markdown/JSON reports, and CI drift checks; no full-conformance claim.

- Add runtime SOAP clients with reflected operations and native validation schemas.
- Reflect WSDL into an Effect HttpApi, OpenAPI schemas, and bounded JSON-to-SOAP handlers.
- Preserve precision and binary values across JSON, map faults/statuses, and propagate cancellation.
- Add a runnable Node REST server with Swagger UI and installed-package bridge tests.

- Implement WSDL 1.1 document/literal client generation and inspection.
- Add Effect SOAP runtime with validation, typed faults, interruption, and bounded responses.
- Resolve local and explicitly allowed remote WSDL/XSD imports and includes.
- Generate deterministic TypeScript, service Layers, and ownership manifests.
- Add CLI regeneration, drift checks, examples, and consumer tests.
