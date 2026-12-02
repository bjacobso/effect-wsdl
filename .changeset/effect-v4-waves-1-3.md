---
"effect-wsdl": minor
---

Migrate to Effect 4.2.0 and deliver Waves 1–3 of the roadmap:

- **Effect 4.2.0 migration**: Update library, runtime, CLI, `effect-wsdl/http-api`, and generated clients to Effect 4.2.0, emitting `Context.Service` client services (`OrdersClient`, `OrdersClient.layer`, `OrdersClient.make`) and structural Effect Schemas.
- **Wave 1 (DX & Runtime)**: Add `runtime-dx` configuration (`timeout`, `Redacted`/effectful `headers`, per-call `InvokeOptions`, rich error causes, payload-safe metrics & tracing spans), readable operation schema names, `effect-wsdl serve` and `generate --watch`, source-excerpt CLI diagnostics, 20 new XSD primitives, and all 11 XSD restriction facets.
- **Wave 2 (Enterprise XSD 1.0 & SOAP 1.2)**: Add `xs:complexContent`, `xs:simpleContent`, `xs:choice`, `xs:all`, SOAP 1.2 bindings (`application/soap+xml`), typed and raw SOAP headers, `wsseUsernameToken` WS-Security helper, and one-way operations.
- **Wave 3 (Portable SOAP Server & Zero Runtime Deps)**: Add `effect-wsdl/server` subpath export (`makeSoapServer`, `SoapServerFault`, `soapResponse`, `handleWebRequest`, `httpApp`, in-memory `toHttpClientLayer()`), replace `saxes` with an owned zero-dependency XML 1.0 + Namespaces 1.0 parser, and expand the conformance suite to 284 demonstrated cases.
