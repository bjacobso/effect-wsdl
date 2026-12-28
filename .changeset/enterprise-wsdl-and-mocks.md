---
"effect-wsdl": minor
---

Support patterns common in large enterprise WSDLs, and generate typed in-memory mocks.

- Load WSDLs whose address is a placeholder. Generated clients then require `endpoint`; `generate` accepts an `endpoint` option (`--endpoint`).
- Accept an absent `soapAction`, sent as `SOAPAction: ""` (SOAP 1.1) or omitted (SOAP 1.2).
- Keep portType faults that have no binding, marked `unbound`. Their details decode when they match and otherwise become `UnknownFault`.
- Support `xs:choice` nested in `xs:sequence` (and the reverse), extension of choice content, and responses with an empty SOAP Body.
- Report unsupported constructs per operation. Diagnostics carry `operation`, and `operations` / `skipUnsupported` (`--operation`, `--skip-unsupported`) select what to generate, call, or serve. Generation still fails by default when any selected operation is unsupported.
- Emit `testing.ts` with a typed `<Client>Mock`, and add the `effect-wsdl/testing` subpath with `declaredFault` and `makeRuntimeMock`.
