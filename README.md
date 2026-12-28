# effect-wsdl

Generate typed TypeScript SOAP clients from WSDL, build clients at runtime, or expose a WSDL as a JSON HTTP API using [Effect](https://effect.website/).

**Working alpha (`0.2.0-alpha.0`, Effect 4.2.0).** The generator, runtime client, portable SOAP server, and reflected `HttpApi` bridge cover WSDL 1.1 (SOAP 1.1 & 1.2) and a broad XSD 1.0 subset with zero runtime dependencies (an owned XML 1.0 parser replaces `saxes`; `effect` is the only peer dependency). See the [compatibility report](./docs/CONFORMANCE.md) for supported features, unsupported boundaries, and known validation gaps.

## Install

Requires Node.js 22+ and TypeScript 5.9.3+ for generated clients.

```sh
pnpm add effect-wsdl@alpha effect
```

Use the installed `effect-wsdl` CLI to inspect WSDLs, generate clients, or serve a JSON HTTP bridge:

```sh
pnpm exec effect-wsdl inspect ./contracts/orders.wsdl --json
pnpm exec effect-wsdl generate ./contracts/orders.wsdl --out ./src/generated
pnpm exec effect-wsdl generate ./contracts/orders.wsdl --out ./src/generated --check
pnpm exec effect-wsdl generate ./contracts/orders.wsdl --out ./src/generated --watch
pnpm exec effect-wsdl generate ./contracts/orders.wsdl --out ./src/generated --operation GetOrder
pnpm exec effect-wsdl serve ./contracts/orders.wsdl --port 3000
```

## Try it locally

Requires Node.js 22+ and pnpm 10.20.0.

```sh
git clone https://github.com/bjacobso/effect-wsdl.git
cd effect-wsdl
pnpm install --frozen-lockfile
pnpm build
node dist/cli/index.js inspect test/fixtures/orders.wsdl --json
node dist/cli/index.js generate test/fixtures/orders.wsdl --out examples/generated
node dist/cli/index.js generate test/fixtures/orders.wsdl --out examples/generated --check
pnpm example
```

The example starts its own local SOAP server, calls it with a generated client, handles a declared fault, and shuts down. No external service or credentials are needed. The package exports ESM and TypeScript declarations.

## Generated client

```ts
import { Effect } from "effect"
import { FetchHttpClient } from "effect/http"
import { OrdersClient } from "./generated/index.js"

const program = Effect.gen(function* () {
  const orders = yield* OrdersClient.make({
    endpoint: "https://example.com/soap/orders",
    timeout: "10 seconds"
  })
  return yield* orders.getOrder({ orderId: "order-123" })
})

const runnable = program.pipe(Effect.provide(FetchHttpClient.layer))
// Execute at your application boundary with Effect.runPromise(runnable).
```

For dependency injection, `OrdersClient` is an Effect `Context.Service` — yield it directly and provide `OrdersClient.layer(config)`. See [the executable example](./examples/demo.ts).

Generated files include readable request/response/fault schemas (`GetOrderInput`, `GetOrderOutput`, `GetOrderFault`), structural Effect 4 schemas, XML metadata, the client service, JSDoc comments from WSDL/XSD `<documentation>`, and an ownership manifest. The exported `names` mapping records original operation names and generated method names.

Errors distinguish input validation, transport, timeouts, HTTP status, response decoding, and SOAP 1.1/1.2 faults. Handle a declared fault through `error._tag === "SoapFault"`, then narrow `error.detail._tag` to its WSDL fault name. Unmatched details use `UnknownFault`. Default timeout is 30 seconds and response limit is 10 MiB. Requests support Effect interruption, per-call `InvokeOptions` (`endpoint`, `timeout`, `headers`, `soapHeaders`), and payload-safe metrics (`soapRequestsTotal`, `soapFaultsTotal`, `soapDurationMs`), and do not retry automatically.

Pass HTTP authentication through `config.headers` (static values, `Redacted.Redacted<string>`, or an `Effect`) or your injected `HttpClient`. Pass SOAP headers through `config.soapHeaders` or per-call `soapHeaders` using typed records, `typedSoapHeader`, `rawSoapHeader`, or `wsseUsernameToken` (WS-Security `UsernameToken` with `PasswordText` or `PasswordDigest`). SOAP protocol HTTP headers are reserved. The runtime disables platform HTTP tracing for these requests to avoid automatically capturing sensitive URLs and headers.

### Large contracts and placeholder addresses

`--operation <name>` (repeatable; `operations` in the library) generates only the named operations and the types they reach. One unsupported construct disables only the operations that reach it: `inspect --json` lists them in `diagnostics`, each with its `operation`. Generation, `makeClient`, `makeHttpApi`, and `makeSoapServer` still reject a port containing unsupported operations unless you name supported ones or pass `--skip-unsupported` (`skipUnsupported: true`).

Some vendors publish a placeholder such as `location="Orders"` because the real host is customer-specific. Those contracts load, and `endpoint` becomes a required option of the generated `make` and `layer`. Pass `--endpoint <url>` to generate a default instead.

### Untyped XML content

An `xs:any` wildcard becomes a `$any` property: a readonly array of `XmlAny.Element`, empty when there is no content. An element is plain data: a `namespace`, a `local` name, `attributes`, and `children` (elements and text, in document order). Prefixes are declared for you when encoding.

```ts
import { XmlAny } from "effect-wsdl/runtime";

// Build elements in one namespace...
const b = XmlAny.namespace("urn:boxes");
const box = b("Box", { id: "1" }, [b("Lid", "blue"), b("Weight", "12")]);

// ...or paste a payload. Interpolated strings are always text, never markup.
const same = XmlAny.xml`<Box xmlns="urn:boxes" id=${id}><Lid>${colour}</Lid><Weight>12</Weight></Box>`;

const reply = yield* client.send({ $any: [box] });

XmlAny.child(box, b.name("Lid")); // Option<XmlAny.Element>
XmlAny.text(box, b.name("Lid")); // Option.some("blue")
XmlAny.children(box, b.name("Item")); // ReadonlyArray<XmlAny.Element>
XmlAny.attribute(box, "id"); // Option.some("1")
XmlAny.toString(box); // <Box xmlns="urn:boxes" id="1"><Lid>blue</Lid>...
```

Names can also be strings: `"{urn:boxes}Lid"`, or `"Lid"` for an element or attribute **without** a namespace. A bare name never means "any namespace". `XmlAny.namespace("")` builds elements without a namespace, and a namespaced attribute is written `{ "{urn:q}id": "1" }`.

In `XmlAny.xml`, elements can be interpolated as children, prefixes must be declared in the template, whitespace is kept, and backslashes are literal. A malformed template throws `XmlParseError`. For XML that is not a literal, `XmlAny.parse(text)` returns a `Result`; use `Effect.fromResult` to lift it.

The content is checked for well-formedness, occurrence bounds, and the wildcard's `namespace` constraint. It is not checked against its schema, even if the contract declares that element.

## Testing with mocks

Generation also emits `testing.ts`. Its mock runs your handlers behind an in-memory SOAP server, so requests, headers, faults, and responses go through the real XML encoding and decoding without sockets, the WSDL file, or an endpoint:

```ts
import { Effect } from "effect"
import { declaredFault } from "effect-wsdl/testing"
import { OrdersClientMock } from "./generated/testing.js"

const mock = OrdersClientMock.make({
  getOrder: ({ orderId }) =>
    orderId === "missing"
      ? Effect.fail(declaredFault("OrderNotFound", { orderId }))
      : Effect.succeed({ orderId, status: "shipped", total: "19.99" })
})

await Effect.runPromise(program.pipe(Effect.provide(mock.layer)))
mock.callsTo("getOrder")[0]?.input.orderId // also soapHeaders, httpHeaders, requestXml
```

`OrdersClientMock.layer(handlers)` is the one-line form when you do not need the recorded calls. Handler inputs, outputs, and faults are typed per operation. An unmocked operation fails with a SOAP fault that names it, and so does a handler that returns an invalid value. `OrdersClientMock.sample("getOrder", overrides)` returns the smallest valid output; it throws for values it cannot derive, such as those with a pattern facet.

| Use | When |
| --- | --- |
| `OrdersClientMock` | Default. Exercises encoding, validation, headers, and fault mapping |
| `OrdersClient.layerTest` | Stub the service directly, including errors the wire cannot produce, such as `TimeoutError` |
| `mock.server` | Serve the mock over HTTP with `handleWebRequest` or `httpApp` |
| `makeRuntimeMock(contract, handlers)` | Contracts loaded at runtime; handlers use WSDL operation names |

To test your own client configuration, provide `mock.httpClientLayer` to `OrdersClient.layer(config)`. Recorded calls contain credentials exactly as sent. `testing.ts` is not exported from the generated `index.ts`, which keeps the server out of production bundles. See [the mock example](./examples/mock.ts).

## Runtime client — no generated files

```ts
import { Effect } from "effect"
import { FetchHttpClient } from "effect/http"
import { load, makeClient } from "effect-wsdl"
import { nodeLoader } from "effect-wsdl/node"

const program = Effect.gen(function* () {
  const contract = yield* load("./contracts/orders.wsdl")
  const client = yield* makeClient(contract)
  return yield* client.call("GetOrder", { orderId: "order-123" })
}).pipe(
  Effect.provide(nodeLoader(["./contracts"])),
  Effect.provide(FetchHttpClient.layer)
)
```

`makeClient` interprets the loaded contract without emitting or evaluating source code. Calls use original WSDL names; `client.operations` exposes definitions and native schemas. Results have static type `unknown` because the contract is discovered at runtime. Native values retain `bigint` and `Uint8Array`; source-generated clients remain available for compile-time operation types.

## WSDL → JSON HTTP API

Start a local adapter and Swagger UI for a WSDL whose upstream SOAP service is running:

```sh
pnpm rest ./contracts/orders.wsdl 3000
# POST http://127.0.0.1:3000/soap/GetOrder
# Swagger UI: http://127.0.0.1:3000/docs

curl http://127.0.0.1:3000/soap/GetOrder \
  -H 'content-type: application/json' \
  -d '{"orderId":"order-123"}'
```

The reusable bridge lives in `effect-wsdl/http-api`:

```ts
import { Effect, Layer } from "effect"
import { FetchHttpClient, HttpRouter, HttpServer } from "effect/http"
import { makeHttpApi } from "effect-wsdl/http-api"

// contract is the result of load(...).
const bridge = await Effect.runPromise(makeHttpApi(contract, {
  prefix: "/api/orders",
  operations: ["GetOrder"],
  client: { endpoint: "https://example.com/soap/orders" }
}))

const { handler, dispose } = HttpRouter.toWebHandler(
  bridge.layer.pipe(
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(HttpServer.layerServices)
  )
)
// Mount handler(Request) in your host; call dispose() on shutdown.
// bridge.api is an Effect HttpApi; bridge.openApi is its OpenAPI document.
```

Each selected operation becomes a JSON `POST` route. WSDL provides no reliable resource/method semantics for inferring GET, PATCH, or DELETE. Bodies preserve the existing schema shape. Reflected OpenAPI schemas describe recursive objects, enums, arrays, and attributes. Large integers use JSON strings, binary values use base64, and non-finite numbers use `"INF"`, `"-INF"`, or `"NaN"`. Decimal strings retain precision.

See [REST mapping and integration](./docs/REST.md) for errors, limits, hosting, and lifecycle. The [Node server example](./examples/serve-rest.ts) uses `@effect/platform-node` as a host dependency; the bridge itself uses only the `effect` peer dependency.

## Portable SOAP server

Serve a WSDL contract in-process or over HTTP with `effect-wsdl/server`:

```ts
import { Effect } from "effect"
import { makeSoapServer, SoapServerFault } from "effect-wsdl/server"
import { OrdersClient } from "./generated/index.js"

// contract is the result of load(...).
const server = await Effect.runPromise(
  makeSoapServer(contract, {
    GetOrder: (input: { orderId: string }) =>
      input.orderId === "missing"
        ? Effect.fail(
            new SoapServerFault({
              fault: "OrderNotFound",
              detail: { orderId: input.orderId },
              message: "Order not found"
            })
          )
        : Effect.succeed({ orderId: input.orderId, status: "shipped", total: "19.99" })
  })
)

// Test generated or runtime clients in memory with no sockets:
const order = await Effect.runPromise(
  Effect.gen(function* () {
    const client = yield* OrdersClient.make({ endpoint: "http://in-memory.test/soap" })
    return yield* client.getOrder({ orderId: "order-123" })
  }).pipe(Effect.provide(server.toHttpClientLayer()))
)
```

`makeSoapServer` supports SOAP 1.1 and 1.2, input/output SOAP headers, `mustUnderstand` enforcement, one-way operations, and declared faults via `SoapServerFault`. Mount `server.handleWebRequest` or `server.httpApp` in any Web Fetch or Effect HTTP host, or call `server.toHttpClientLayer()` to test clients in memory.

## Library API

```ts
import { Effect } from "effect"
import { generate, inspect, load } from "effect-wsdl"
import { nodeLoader } from "effect-wsdl/node"

const program = Effect.gen(function* () {
  const contract = yield* load("./contracts/orders.wsdl")
  const summary = inspect(contract)
  const generated = yield* generate(contract, {
    service: "{urn:orders}Orders",
    port: "OrdersSoap"
  })
  return { summary, files: generated.files }
}).pipe(Effect.provide(nodeLoader(["./contracts"])))
```

Generation returns files in memory; it does not write or start a runtime. `ResourceLoader` is an injectable Effect service. `memoryLoader` accepts a map keyed by absolute source URLs for tests. The runtime subpath (`effect-wsdl/runtime`) has no filesystem, source-loader, generator, or server imports.

## Sources and output

Local imports are limited to the source directory by default; use repeatable `--root` options for additional roots. WSDL imports and XSD imports/includes resolve relative to their containing document. Library `load` options expose byte, count, depth, and deadline limits, plus a namespace-to-location `catalog` for imports without locations.

Remote access is opt-in:

```sh
effect-wsdl inspect https://services.example.com/orders.wsdl \
  --allow-host services.example.com --json
```

Every imported host must also be allowed. Hosts include nondefault ports. DNS addresses are validated and pinned for the connection; private networks are blocked unless `--allow-private-addresses` is explicitly supplied. Redirects, URL credentials, compressed sources, remote-to-local imports, DTDs, and custom entities are rejected. Library settings are the second argument to `nodeLoader(roots, { allowHosts, allowPrivateAddresses })`.

Use a dedicated generated-output directory. The CLI refuses unowned files and output symlinks, stages replacements, and restores the old generation if replacement fails. `--check` never writes. A hard process kill can leave a sibling `.effect-wsdl-lock/previous` directory containing the old generation; stop other generators before manually recovering it. Inspect that backup before removing a stale lock.

CLI exit codes: `0` success, `1` contract/I/O failure, `2` invalid usage, `3` stale or missing generated output. `inspect --json` emits versioned machine-readable results, including compatibility diagnostics.

## Compatibility

| Supported | Boundary |
| --- | --- |
| WSDL 1.1, SOAP 1.1 & SOAP 1.2 over HTTP | Document/literal request-response and one-way operations, one element-based body part (responses may have none), absent `soapAction`, placeholder addresses, typed & raw SOAP headers, WS-Security `UsernameToken` |
| Wrapped and bare elements | Preserve schema value shape; no automatic wrapper flattening |
| Declared and generic faults | SOAP 1.1 & 1.2 literal details, fault detection on 2xx and error statuses, declared faults without a binding |
| XSD imports/includes | Relative references, chameleon includes, cyclic document graphs |
| Complex & simple-content types | `xs:sequence` and `xs:choice` (including nested in each other), `xs:all`, `xs:simpleContent` (`$value`/`$attributes`), `xs:complexContent` extension/restriction, local & referenced attributes (`xs:attribute ref`), recursive types, global element references |
| Wildcards | `xs:any` ending a sequence, with `processContents` `lax` or `skip`, as an untyped tree in `$any`; occurrence bounds and `namespace` constraints are enforced |
| Values & defaults | Optional/nil/empty distinctions, readonly arrays with occurrence bounds, `default` and `fixed` element/attribute values |
| Primitives (38 XSD 1.0 built-ins) | Strings (`string`, `normalizedString`, `token`, `language`, `NMTOKEN`, `Name`, `NCName`, `ID`, `IDREF`, `anyURI`), booleans, bounded integers, bigint integers (`integer`, `nonPositiveInteger`, `negativeInteger`, `nonNegativeInteger`, `positiveInteger`, `long`, `unsignedLong`), decimal strings, float/double, temporal lexical strings (`date`, `dateTime`, `time`, `duration`, `gYear`, `gYearMonth`, `gMonthDay`, `gDay`, `gMonth`), binary bytes (`base64Binary`, `hexBinary`) |
| Facets & enumerations | Enumerations plus `length`, `minLength`, `maxLength`, `pattern`, `whiteSpace`, `minInclusive`, `maxInclusive`, `minExclusive`, `maxExclusive`, `totalDigits`, `fractionDigits` |
| Documentation | WSDL & XSD `<documentation>` emitted as JSDoc and OpenAPI descriptions |

Unsupported: repeated `xs:sequence`/`xs:choice`, WSDL 2.0, RPC/encoded bindings, solicit-response/notification operations, SOAP `headerfault`, WS-Policy/WS-Addressing/MTOM/MIME attachments, `mixed` content, `xs:any` that is `strict` (the default), inside a choice, followed by other content, or restricted, `xs:anyAttribute`, `xs:unique`/`xs:key` identity constraints, `xs:list`/`xs:union`, `xsi:type` type substitution, `substitutionGroup`, `xs:anyType`/`xs:anySimpleType`/`xs:QName`/`xs:NOTATION`, and list-derived built-ins (`NMTOKENS`, `IDREFS`, `ENTITY`, `ENTITIES`). Nillable types with required attributes and ambiguous element-property names are rejected. Nil values cannot carry attributes; `UnknownFault` is reserved. Only UTF-8 XML 1.0 is accepted.

See [SPEC.md](./SPEC.md), [PLAN.md](./PLAN.md), and [design decisions](./docs/DECISIONS.md).

### Conformance coverage and known gaps

The [generated compatibility report](./docs/CONFORMANCE.md) records supported examples, explicit rejections, validation defects, behavioral failures, and untested areas. It combines focused WSDL/XSD probes with all 324 examples from an adapted W3C databinding source catalog. This is not full WSDL conformance or an official W3C certification. [Method, upstream suites, and provenance](./conformance/README.md).

```sh
pnpm conformance           # run offline and summarize current observations
pnpm conformance --check   # compare against the reviewed report (also runs in CI)
pnpm conformance --strict  # exits nonzero while missing or untested cases remain
```

## Development

```sh
pnpm check       # lint, typecheck, build, tests (including tarball consumer)
pnpm format
pnpm example
```

Tests cover local HTTP calls, independent XML expectations, generated consumer compilation, property-based codecs, resource policies, rollback, and CLI exit codes. CI runs on Node.js 22 and 24. Package tests need registry access to install pinned dependencies into a temporary project.

Conformance regression tests check agreement with recorded observations, including known failures; their passing count is not a conformance score.

Contributions should include a redistributable WSDL/XSD fixture and wire expectations. See [CONTRIBUTING.md](./CONTRIBUTING.md). Do not contribute private contracts or credentials.

## License

[MIT](./LICENSE).
