---
"effect-wsdl": minor
---

Support `xs:any` wildcards as untyped XML trees.

- A type whose sequence ends with a `lax` or `skip` wildcard has a `$any: ReadonlyArray<XmlElement>` property. Occurrence bounds and `namespace` constraints are enforced when encoding and decoding.
- `effect-wsdl/runtime` exports `XmlElement` (type and schema), `xmlElement` to build one, `xmlToString` to serialize one, and `xmlAny`, which generated code uses.
- Clients, servers, mocks, and the JSON HTTP API all carry the content, in document order.
- `strict` wildcards (the XSD default), wildcards inside a choice or before other content, and `xs:anyAttribute` remain unsupported, with specific diagnostics.

Operations that were unsupported only because of such a wildcard are now generated, so `--skip-unsupported` output can gain operations.
