---
"effect-wsdl": minor
---

Support `xs:any` wildcards as untyped XML trees.

- A type whose sequence ends with a `lax` or `skip` wildcard has a `$any: ReadonlyArray<XmlAny.Element>` property. Occurrence bounds and `namespace` constraints are enforced when encoding and decoding.
- `effect-wsdl/runtime` exports the `XmlAny` module. Build elements with `XmlAny.element`, `XmlAny.namespace`, or the `XmlAny.xml` template; parse with `XmlAny.parse`; read with `child`, `children`, `text`, and `attribute`; serialize with `XmlAny.toString`. It also exports `XmlParseError`.
- Clients, servers, mocks, and the JSON HTTP API all carry the content, in document order.
- `strict` wildcards (the XSD default), wildcards inside a choice or before other content, and `xs:anyAttribute` remain unsupported, with specific diagnostics.

Operations that were unsupported only because of such a wildcard are now generated, so `--skip-unsupported` output can gain operations.
