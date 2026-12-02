import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { Duration, Effect, Fiber, Metric, Redacted, Result, Schema, Tracer } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { load, makeClient, memoryLoader } from "../src/index.js";
import type { Operation } from "../src/model/index.js";
import {
  type ClientConfig,
  HttpStatusError,
  InputValidationError,
  type InvokeOptions,
  invoke,
  isRetryable,
  ResponseDecodeError,
  rawSoapHeader,
  SoapFault,
  schemaFor,
  soapDurationMs,
  soapFaultsTotal,
  soapRequestsTotal,
  TimeoutError,
  TransportError,
  typedSoapHeader,
  WSSE_BASE64_ENCODING,
  WSSE_NS,
  WSSE_PASSWORD_DIGEST,
  WSSE_PASSWORD_TEXT,
  WSU_NS,
  wsseUsernameToken,
} from "../src/runtime/index.js";
import { attr, ENV12, parseXml } from "../src/xml.js";

const wsdl = await readFile(new URL("./fixtures/orders.wsdl", import.meta.url), "utf8");
const contract = await Effect.runPromise(
  load("file:///orders.wsdl").pipe(Effect.provide(memoryLoader({ "file:///orders.wsdl": wsdl }))),
);
const op = contract.ports[0]!.operations[0]!;
const envelope = (body: string, header = "") =>
  `<e:Envelope xmlns:e="http://schemas.xmlsoap.org/soap/envelope/">${header}<e:Body>${body}</e:Body></e:Envelope>`;
const envelope12 = (body: string, header = "") =>
  `<e:Envelope xmlns:e="${ENV12}">${header}<e:Body>${body}</e:Body></e:Envelope>`;
const successBody =
  '<o:GetOrderResponse xmlns:o="urn:orders"><o:orderId>123</o:orderId><o:status>shipped</o:status><o:total>12345678901234567890.001</o:total></o:GetOrderResponse>';
const faultBody = (detail: string) =>
  `<e:Fault><faultcode>e:Client</faultcode><faultstring>Order missing</faultstring><detail>${detail}</detail></e:Fault>`;
interface Output {
  readonly orderId: string;
  readonly status: "pending" | "shipped";
  readonly total: string;
}
const output = schemaFor<Output>(op.output!, contract.types);
const fault = Schema.Struct({
  _tag: Schema.Literal("OrderNotFound"),
  value: schemaFor<{ readonly orderId: string }>(op.faults[0]!.element, contract.types),
});
let server: Server;
let endpoint: string;
let requests = 0;
let cancelled = 0;
let lastRequest = "";
let lastAction: string | undefined;
let lastHeaders: Record<string, string | string[] | undefined> = {};
let lastPath = "";
beforeAll(async () => {
  server = createServer(async (req, res) => {
    requests++;
    res.on("close", () => {
      if (!res.writableEnded) cancelled++;
    });
    let text = "";
    for await (const chunk of req) text += chunk;
    lastRequest = text;
    lastAction = req.headers.soapaction as string;
    lastHeaders = { ...req.headers };
    lastPath = req.url ?? "";
    res.setHeader("content-type", "text/xml");
    if (req.url === "/slow") {
      return;
    }
    if (req.url === "/large") {
      res.write(envelope(successBody));
      res.end(" ".repeat(10000));
      return;
    }
    if (req.url === "/status") {
      res.statusCode = 503;
      res.setHeader("retry-after", "120");
      res.end("upstream unavailable");
      return;
    }
    if (req.url === "/rate-limited") {
      res.statusCode = 429;
      res.setHeader("retry-after", "45");
      res.end("too many requests");
      return;
    }
    if (req.url === "/xml") {
      res.end("<broken>");
      return;
    }
    if (req.url === "/wrong") {
      res.end(envelope(successBody.replace("shipped", "invalid")));
      return;
    }
    if (req.url === "/header") {
      res.end(
        envelope(
          successBody,
          '<e:Header><x:Token xmlns:x="urn:security" e:mustUnderstand="1"/></e:Header>',
        ),
      );
      return;
    }
    if (req.url?.startsWith("/fault")) {
      res.statusCode = req.url === "/fault200" ? 200 : 500;
      res.end(
        envelope(
          faultBody(
            '<o:OrderNotFound xmlns:o="urn:orders"><o:orderId>123</o:orderId></o:OrderNotFound>',
          ),
        ),
      );
      return;
    }
    if (req.url === "/unknown") {
      res.statusCode = 500;
      res.end(envelope(faultBody('<Other xmlns="urn:other"/>')));
      return;
    }
    if (req.url === "/header-declared") {
      res.end(
        envelope(
          successBody,
          '<e:Header><h:TraceId xmlns:h="urn:headers" e:mustUnderstand="1">trace-42</h:TraceId></e:Header>',
        ),
      );
      return;
    }
    if (req.url === "/header-declared-invalid") {
      res.end(
        envelope(
          successBody,
          '<e:Header><h:Count xmlns:h="urn:headers" e:mustUnderstand="1">not-an-int</h:Count></e:Header>',
        ),
      );
      return;
    }
    if (req.url === "/soap12") {
      res.setHeader("content-type", "application/soap+xml; charset=utf-8");
      res.end(envelope12(successBody));
      return;
    }
    if (req.url === "/soap12-fault") {
      res.statusCode = 500;
      res.setHeader("content-type", "application/soap+xml; charset=utf-8");
      res.end(
        envelope12(
          `<e:Fault xmlns:o="urn:orders">` +
            `<e:Code><e:Value>e:Sender</e:Value><e:Subcode><e:Value>o:BadOrder</e:Value></e:Subcode></e:Code>` +
            `<e:Reason><e:Text xml:lang="fr">Commande introuvable</e:Text><e:Text xml:lang="en">Order missing in 1.2</e:Text></e:Reason>` +
            `<e:Node>http://example.com/soap-node</e:Node>` +
            `<e:Role>http://www.w3.org/2003/05/soap-envelope/role/ultimateReceiver</e:Role>` +
            `<e:Detail><o:OrderNotFound><o:orderId>123</o:orderId></o:OrderNotFound></e:Detail>` +
            `</e:Fault>`,
        ),
      );
      return;
    }
    if (req.url === "/soap12-fault-unknown") {
      res.statusCode = 500;
      res.setHeader("content-type", "application/soap+xml; charset=utf-8");
      res.end(
        envelope12(
          `<e:Fault>` +
            `<e:Code><e:Value>e:Receiver</e:Value></e:Code>` +
            `<e:Reason><e:Text xml:lang="de">Fehler</e:Text></e:Reason>` +
            `</e:Fault>`,
        ),
      );
      return;
    }
    if (req.url === "/soap12-fault-malformed") {
      res.statusCode = 500;
      res.setHeader("content-type", "application/soap+xml; charset=utf-8");
      res.end(envelope12(`<e:Fault><e:Code><e:Value>e:Sender</e:Value></e:Code></e:Fault>`));
      return;
    }
    if (req.url === "/soap12-mu-false") {
      res.setHeader("content-type", "application/soap+xml; charset=utf-8");
      res.end(
        envelope12(
          successBody,
          '<e:Header><x:Opt xmlns:x="urn:opt" e:mustUnderstand="false"/><x:Opt2 xmlns:x="urn:opt" e:mustUnderstand="0"/></e:Header>',
        ),
      );
      return;
    }
    if (req.url === "/soap12-mu-true") {
      res.setHeader("content-type", "application/soap+xml; charset=utf-8");
      res.end(
        envelope12(
          successBody,
          '<e:Header><x:Token xmlns:x="urn:security" e:mustUnderstand="true"/></e:Header>',
        ),
      );
      return;
    }
    if (req.url === "/soap12-mu-invalid") {
      res.setHeader("content-type", "application/soap+xml; charset=utf-8");
      res.end(
        envelope12(
          successBody,
          '<e:Header><x:Token xmlns:x="urn:security" e:mustUnderstand="yes"/></e:Header>',
        ),
      );
      return;
    }
    if (req.url === "/soap12-mu-declared") {
      res.setHeader("content-type", "application/soap+xml; charset=utf-8");
      res.end(
        envelope12(
          successBody,
          '<e:Header><h:TraceId xmlns:h="urn:headers" e:mustUnderstand="true" e:role="http://www.w3.org/2003/05/soap-envelope/role/next">trace-12</h:TraceId></e:Header>',
        ),
      );
      return;
    }
    if (req.url === "/oneway-200") {
      res.statusCode = 200;
      res.end("");
      return;
    }
    if (req.url === "/oneway-202") {
      res.statusCode = 202;
      res.end("");
      return;
    }
    if (req.url === "/oneway-204") {
      res.statusCode = 204;
      res.end();
      return;
    }
    if (req.url === "/oneway-empty-body") {
      res.statusCode = 200;
      res.end(envelope(""));
      return;
    }
    if (req.url === "/oneway-empty-body-12") {
      res.statusCode = 202;
      res.setHeader("content-type", "application/soap+xml; charset=utf-8");
      res.end(envelope12(""));
      return;
    }
    res.end(envelope(successBody));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing server address");
  endpoint = `http://127.0.0.1:${address.port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
const call = (
  path = "/",
  input: unknown = { orderId: "123" },
  config: ClientConfig = {},
  callOptions?: InvokeOptions,
) =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    return yield* invoke(
      http,
      op,
      contract.types,
      endpoint + path,
      config,
      input,
      output,
      fault,
      callOptions,
    );
  }).pipe(Effect.provide(FetchHttpClient.layer));
describe("SOAP runtime", () => {
  it("posts escaped SOAP XML with the exact action and decodes values", async () => {
    expect(await Effect.runPromise(call("/", { orderId: "a<&" }))).toEqual({
      orderId: "123",
      status: "shipped",
      total: "12345678901234567890.001",
    });
    expect(lastRequest).toContain("a&lt;&amp;");
    expect(lastAction).toBe('"urn:orders/GetOrder"');
  });
  it("validates before accessing the network", async () => {
    const before = requests;
    const result = await Effect.runPromise(call("/", { orderId: 42 }).pipe(Effect.result));
    expect(Result.isFailure(result) && result.failure._tag).toBe("InputValidationError");
    expect(requests).toBe(before);
  });
  it.each(["/fault", "/fault200"])("decodes a declared SOAP fault at %s", async (path) => {
    const result = await Effect.runPromise(call(path).pipe(Effect.result));
    if (Result.isSuccess(result)) throw new Error("Expected failure");
    expect(result.failure._tag).toBe("SoapFault");
    if (result.failure._tag === "SoapFault")
      expect(result.failure.detail).toEqual({ _tag: "OrderNotFound", value: { orderId: "123" } });
  });
  it("preserves undeclared faults as generic faults", async () => {
    const result = await Effect.runPromise(call("/unknown").pipe(Effect.result));
    expect(
      Result.isFailure(result) && result.failure._tag === "SoapFault" && result.failure.detail,
    ).toEqual({ _tag: "UnknownFault", xmlName: "{urn:other}Other" });
  });
  it.each([
    ["/status", "HttpStatusError"],
    ["/xml", "ResponseDecodeError"],
    ["/wrong", "ResponseDecodeError"],
    ["/header", "ResponseDecodeError"],
  ])("classifies %s as %s", async (path, tag) => {
    const result = await Effect.runPromise(call(path).pipe(Effect.result));
    expect(Result.isFailure(result) && result.failure._tag).toBe(tag);
  });
  it("enforces body limits and configurable deadlines without retries", async () => {
    const result = await Effect.runPromise(
      call("/large", undefined, { maxResponseBytes: 100 }).pipe(Effect.result),
    );
    expect(Result.isFailure(result) && result.failure._tag).toBe("ResponseDecodeError");
    const before = requests;
    const timeout = await Effect.runPromise(
      call("/slow", undefined, { timeoutMs: 50 }).pipe(Effect.result),
    );
    expect(Result.isFailure(timeout) && timeout.failure._tag).toBe("TimeoutError");
    expect(requests).toBe(before + 1);
  });
  it("retains interruption and cancels the HTTP request", async () => {
    const before = cancelled;
    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(call("/slow"));
        yield* Effect.sleep("50 millis");
        yield* Fiber.interrupt(fiber);
        return yield* Fiber.await(fiber);
      }),
    );
    expect(exit._tag).toBe("Failure");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(cancelled).toBeGreaterThan(before);
  });
  it("rejects protocol header overrides and invalid configuration", async () => {
    for (const config of [
      { headers: { SOAPAction: "evil" } },
      { timeoutMs: -1 },
      { timeout: "0 millis" as const },
      { timeout: Duration.infinity },
      { maxResponseBytes: 0 },
    ]) {
      const result = await Effect.runPromise(call("/", undefined, config).pipe(Effect.result));
      expect(Result.isFailure(result) && result.failure._tag).toBe("InputValidationError");
    }
  });
  it("supports Duration timeouts and prefers timeout over timeoutMs", async () => {
    const stringTimeout = await Effect.runPromise(
      call("/slow", undefined, { timeout: "50 millis" }).pipe(Effect.result),
    );
    expect(Result.isFailure(stringTimeout) && stringTimeout.failure._tag).toBe("TimeoutError");

    const prefersDuration = await Effect.runPromise(
      call("/slow", undefined, { timeout: Duration.millis(50), timeoutMs: 10_000 }).pipe(
        Effect.result,
      ),
    );
    expect(Result.isFailure(prefersDuration) && prefersDuration.failure._tag).toBe("TimeoutError");
  });
  it("supports Redacted and Effectful headers without leaking secrets", async () => {
    await Effect.runPromise(
      call("/", undefined, {
        headers: {
          Authorization: Redacted.make("Bearer static-secret-token"),
          "X-Custom": "plain",
        },
      }),
    );
    expect(lastHeaders.authorization).toBe("Bearer static-secret-token");
    expect(lastHeaders["x-custom"]).toBe("plain");

    let tokenSeq = 0;
    const dynamicHeaders = Effect.sync(() => ({
      Authorization: Redacted.make(`Bearer dynamic-${++tokenSeq}`),
    }));
    await Effect.runPromise(call("/", undefined, { headers: dynamicHeaders }));
    expect(lastHeaders.authorization).toBe("Bearer dynamic-1");
    await Effect.runPromise(call("/", undefined, { headers: dynamicHeaders }));
    expect(lastHeaders.authorization).toBe("Bearer dynamic-2");

    const before = requests;
    const forbidden = await Effect.runPromise(
      call("/", undefined, {
        headers: Effect.succeed({ SOAPAction: "forbidden" }),
      }).pipe(Effect.result),
    );
    expect(Result.isFailure(forbidden) && forbidden.failure._tag).toBe("InputValidationError");
    expect(requests).toBe(before);
  });
  it("supports per-call InvokeOptions overrides for endpoint, timeout, and headers", async () => {
    await Effect.runPromise(
      call(
        "/ignored",
        undefined,
        {
          timeout: "10 seconds",
          headers: {
            "X-Base": "from-config",
            "X-Override": Redacted.make("old-secret"),
          },
        },
        {
          endpoint: `${endpoint}/alt-path`,
          headers: Effect.succeed({
            "x-override": Redacted.make("new-secret"),
            "X-Call": "from-call",
          }),
        },
      ),
    );
    expect(lastPath).toBe("/alt-path");
    expect(lastHeaders["x-base"]).toBe("from-config");
    expect(lastHeaders["x-override"]).toBe("new-secret");
    expect(lastHeaders["x-call"]).toBe("from-call");

    const overriddenTimeout = await Effect.runPromise(
      call("/slow", undefined, { timeout: "10 seconds" }, { timeout: "40 millis" }).pipe(
        Effect.result,
      ),
    );
    expect(Result.isFailure(overriddenTimeout) && overriddenTimeout.failure._tag).toBe(
      "TimeoutError",
    );

    const badEndpoint = await Effect.runPromise(
      call("/", undefined, {}, { endpoint: "ftp://example.com/soap" }).pipe(Effect.result),
    );
    expect(Result.isFailure(badEndpoint) && badEndpoint.failure._tag).toBe("InputValidationError");
  });
  it("preserves error causes and HttpStatusError response headers", async () => {
    const inputErr = await Effect.runPromise(call("/", { orderId: 42 }).pipe(Effect.result));
    expect(Result.isFailure(inputErr) && inputErr.failure._tag).toBe("InputValidationError");
    if (Result.isFailure(inputErr) && inputErr.failure._tag === "InputValidationError") {
      expect(inputErr.failure.cause).toBeDefined();
    }

    const xmlErr = await Effect.runPromise(call("/xml").pipe(Effect.result));
    expect(Result.isFailure(xmlErr) && xmlErr.failure._tag).toBe("ResponseDecodeError");
    if (Result.isFailure(xmlErr) && xmlErr.failure._tag === "ResponseDecodeError") {
      expect(xmlErr.failure.cause).toBeDefined();
    }

    const schemaErr = await Effect.runPromise(call("/wrong").pipe(Effect.result));
    expect(Result.isFailure(schemaErr) && schemaErr.failure._tag).toBe("ResponseDecodeError");
    if (Result.isFailure(schemaErr) && schemaErr.failure._tag === "ResponseDecodeError") {
      expect(schemaErr.failure.cause).toBeDefined();
    }

    const statusErr = await Effect.runPromise(call("/rate-limited").pipe(Effect.result));
    expect(Result.isFailure(statusErr) && statusErr.failure._tag).toBe("HttpStatusError");
    if (Result.isFailure(statusErr) && statusErr.failure._tag === "HttpStatusError") {
      expect(statusErr.failure.status).toBe(429);
      expect(statusErr.failure.headers?.["retry-after"]).toBe("45");
    }

    const transportErr = await Effect.runPromise(
      Effect.gen(function* () {
        const http = yield* HttpClient.HttpClient;
        return yield* invoke(
          http,
          op,
          contract.types,
          "http://127.0.0.1:1/unreachable",
          { timeout: "2 seconds" },
          { orderId: "123" },
          output,
          fault,
        );
      }).pipe(Effect.provide(FetchHttpClient.layer), Effect.result),
    );
    expect(Result.isFailure(transportErr) && transportErr.failure._tag).toBe("TransportError");
    if (Result.isFailure(transportErr) && transportErr.failure._tag === "TransportError") {
      expect(transportErr.failure.cause).toBeDefined();
    }
  });
  it("classifies retryable vs non-retryable errors via isRetryable", () => {
    expect(isRetryable(new TransportError({ operation: "Op", message: "boom" }))).toBe(true);
    expect(isRetryable(new TimeoutError({ operation: "Op", message: "slow" }))).toBe(true);
    for (const status of [429, 502, 503, 504]) {
      expect(isRetryable(new HttpStatusError({ operation: "Op", status }))).toBe(true);
    }
    for (const status of [400, 401, 403, 404, 422, 500]) {
      expect(isRetryable(new HttpStatusError({ operation: "Op", status }))).toBe(false);
    }
    expect(isRetryable(new InputValidationError({ operation: "Op", message: "bad" }))).toBe(false);
    expect(isRetryable(new ResponseDecodeError({ operation: "Op", message: "bad" }))).toBe(false);
    expect(
      isRetryable(
        new SoapFault({
          operation: "Op",
          code: "Client",
          message: "fault",
          detail: { _tag: "UnknownFault", xmlName: null },
        }),
      ),
    ).toBe(false);
  });
  it("emits payload-safe soap.invoke spans and records metrics", async () => {
    const spans: Array<{ name: string; attributes: Record<string, unknown> }> = [];
    const capturingTracer = Tracer.make({
      span(options) {
        const span = Tracer.nativeTracer.span(options);
        const entry = { name: span.name, attributes: {} as Record<string, unknown> };
        spans.push(entry);
        const origAttribute = span.attribute.bind(span);
        span.attribute = (key, value) => {
          entry.attributes[key] = value;
          return origAttribute(key, value);
        };
        return span;
      },
    });

    const okCounter = Metric.withAttributes(soapRequestsTotal, {
      operation: op.name,
      outcome: "ok",
    });
    const faultCounter = Metric.withAttributes(soapFaultsTotal, { operation: op.name });
    const durationHist = Metric.withAttributes(soapDurationMs, { operation: op.name });

    const secret = "super-secret-bearer-value";
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const okBefore = (yield* Metric.value(okCounter)).count;
        const faultsBefore = (yield* Metric.value(faultCounter)).count;
        const durBefore = (yield* Metric.value(durationHist)).count;

        yield* call(
          "/",
          { orderId: "payload-order-999" },
          { headers: { Authorization: Redacted.make(secret) } },
        );
        yield* call("/fault").pipe(Effect.result);

        const okAfter = (yield* Metric.value(okCounter)).count;
        const faultsAfter = (yield* Metric.value(faultCounter)).count;
        const durAfter = (yield* Metric.value(durationHist)).count;
        return {
          okDelta: okAfter - okBefore,
          faultsDelta: faultsAfter - faultsBefore,
          durDelta: durAfter - durBefore,
        };
      }).pipe(Effect.provideService(Tracer.Tracer, capturingTracer)),
    );

    expect(result.okDelta).toBe(1);
    expect(result.faultsDelta).toBe(1);
    expect(result.durDelta).toBe(2);

    const soapSpans = spans.filter((s) => s.name === "soap.invoke");
    expect(soapSpans).toHaveLength(2);
    expect(soapSpans[0]?.attributes).toEqual({
      "rpc.system": "soap",
      "rpc.method": "GetOrder",
    });
    expect(spans.some((s) => s.name.startsWith("http."))).toBe(false);
    const serialized = JSON.stringify(spans);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("payload-order-999");
    expect(serialized).not.toContain("127.0.0.1");
  });
});

const headerTypes = {
  ...contract.types,
  "{http://www.w3.org/2001/XMLSchema}string": {
    kind: "primitive" as const,
    primitive: "string" as const,
  },
  "{http://www.w3.org/2001/XMLSchema}int": {
    kind: "primitive" as const,
    primitive: "int" as const,
  },
};

const traceIdHeader = {
  name: "TraceId",
  element: {
    namespace: "urn:headers",
    local: "TraceId",
    type: "{http://www.w3.org/2001/XMLSchema}string",
    min: 1,
    max: 1 as const,
    nillable: false,
  },
  mustUnderstand: true,
};

const countHeader = {
  name: "Count",
  element: {
    namespace: "urn:headers",
    local: "Count",
    type: "{http://www.w3.org/2001/XMLSchema}int",
    min: 1,
    max: 1 as const,
    nillable: false,
  },
};

const op12: Operation = {
  ...op,
  soapVersion: "1.2",
  inputHeaders: [traceIdHeader, countHeader],
  outputHeaders: [traceIdHeader, countHeader],
};

const opWithHeaders: Operation = {
  ...op,
  inputHeaders: [traceIdHeader, countHeader],
  outputHeaders: [traceIdHeader, countHeader],
};

const opOneWay: Operation = {
  name: "NotifyOrder",
  action: "urn:orders/NotifyOrder",
  input: op.input,
  faults: op.faults,
  oneWay: true,
};

const opOneWay12: Operation = {
  ...opOneWay,
  soapVersion: "1.2",
};

const invokeOp = <B>(
  operation: Operation,
  outputSchema: Schema.Codec<B>,
  path: string,
  input: unknown = { orderId: "123" },
  config: ClientConfig = {},
  callOptions?: InvokeOptions,
) =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    return yield* invoke(
      http,
      operation,
      headerTypes,
      endpoint + path,
      config,
      input,
      outputSchema,
      fault,
      callOptions,
    );
  }).pipe(Effect.provide(FetchHttpClient.layer));

describe("SOAP 1.2 runtime", () => {
  it("sends SOAP 1.2 envelope and application/soap+xml with action, no SOAPAction header", async () => {
    const res = await Effect.runPromise(invokeOp(op12, output, "/soap12"));
    expect(res).toEqual({
      orderId: "123",
      status: "shipped",
      total: "12345678901234567890.001",
    });
    expect(lastHeaders["content-type"]).toBe(
      'application/soap+xml; charset=utf-8; action="urn:orders/GetOrder"',
    );
    expect(lastHeaders.soapaction).toBeUndefined();
    const parsed = parseXml(lastRequest);
    expect(parsed.namespace).toBe(ENV12);
    expect(parsed.local).toBe("Envelope");
  });

  it("omits action parameter in Content-Type when SOAP 1.2 action is empty", async () => {
    const noActionOp: Operation = { ...op12, action: "" };
    await Effect.runPromise(invokeOp(noActionOp, output, "/soap12"));
    expect(lastHeaders["content-type"]).toBe("application/soap+xml; charset=utf-8");
    expect(lastHeaders.soapaction).toBeUndefined();
  });

  it("rejects SOAP 1.1 response envelope when SOAP 1.2 is expected", async () => {
    const result = await Effect.runPromise(invokeOp(op12, output, "/").pipe(Effect.result));
    expect(Result.isFailure(result) && result.failure._tag).toBe("ResponseDecodeError");
  });

  it("decodes SOAP 1.2 Fault with Code, Subcode, Reason (en), Node, Role, and declared Detail", async () => {
    const result = await Effect.runPromise(
      invokeOp(op12, output, "/soap12-fault").pipe(Effect.result),
    );
    if (Result.isSuccess(result)) throw new Error("Expected SoapFault");
    expect(result.failure._tag).toBe("SoapFault");
    if (result.failure._tag === "SoapFault") {
      expect(result.failure.code).toBe(`{${ENV12}}Sender`);
      expect(result.failure.subcode).toBe("{urn:orders}BadOrder");
      expect(result.failure.message).toBe("Order missing in 1.2");
      expect(result.failure.node).toBe("http://example.com/soap-node");
      expect(result.failure.role).toBe(
        "http://www.w3.org/2003/05/soap-envelope/role/ultimateReceiver",
      );
      expect(result.failure.detail).toEqual({ _tag: "OrderNotFound", value: { orderId: "123" } });
    }
  });

  it("decodes SOAP 1.2 Fault without Detail and falls back to first Reason Text", async () => {
    const result = await Effect.runPromise(
      invokeOp(op12, output, "/soap12-fault-unknown").pipe(Effect.result),
    );
    if (Result.isSuccess(result)) throw new Error("Expected SoapFault");
    expect(result.failure._tag).toBe("SoapFault");
    if (result.failure._tag === "SoapFault") {
      expect(result.failure.code).toBe(`{${ENV12}}Receiver`);
      expect(result.failure.subcode).toBeUndefined();
      expect(result.failure.message).toBe("Fehler");
      expect(result.failure.detail).toEqual({ _tag: "UnknownFault", xmlName: null });
    }
  });

  it("rejects malformed SOAP 1.2 Fault as ResponseDecodeError", async () => {
    const result = await Effect.runPromise(
      invokeOp(op12, output, "/soap12-fault-malformed").pipe(Effect.result),
    );
    expect(Result.isFailure(result) && result.failure._tag).toBe("ResponseDecodeError");
  });

  it("handles SOAP 1.2 mustUnderstand false/0, true/1, invalid values, and declared outputHeaders", async () => {
    const optionalOk = await Effect.runPromise(invokeOp(op12, output, "/soap12-mu-false"));
    expect(optionalOk.orderId).toBe("123");

    const unsupported = await Effect.runPromise(
      invokeOp(op12, output, "/soap12-mu-true").pipe(Effect.result),
    );
    expect(Result.isFailure(unsupported) && unsupported.failure._tag).toBe("ResponseDecodeError");

    const invalidAttr = await Effect.runPromise(
      invokeOp(op12, output, "/soap12-mu-invalid").pipe(Effect.result),
    );
    expect(Result.isFailure(invalidAttr) && invalidAttr.failure._tag).toBe("ResponseDecodeError");

    const declaredOk = await Effect.runPromise(invokeOp(op12, output, "/soap12-mu-declared"));
    expect(declaredOk.orderId).toBe("123");
  });
});

describe("Typed and raw SOAP headers", () => {
  it("serializes typed SOAP headers from config and per-call options (including Effectful)", async () => {
    await Effect.runPromise(
      invokeOp(
        opWithHeaders,
        output,
        "/",
        { orderId: "123" },
        { soapHeaders: { TraceId: "from-config", Count: 7 } },
        { soapHeaders: Effect.succeed({ TraceId: "from-call" }) },
      ),
    );
    const root = parseXml(lastRequest);
    expect(root.children).toHaveLength(2);
    const headerNode = root.children[0]!;
    expect(headerNode.local).toBe("Header");
    expect(headerNode.children).toHaveLength(2);
    const countNode = headerNode.children.find((c) => c.local === "Count")!;
    const traceNode = headerNode.children.find((c) => c.local === "TraceId")!;
    expect(countNode.text).toBe("7");
    expect(traceNode.text).toBe("from-call");
    expect(attr(traceNode, "mustUnderstand", "http://schemas.xmlsoap.org/soap/envelope/")).toBe(
      "1",
    );
  });

  it("serializes SOAP 1.2 mustUnderstand='true' on typed request headers", async () => {
    await Effect.runPromise(
      invokeOp(
        op12,
        output,
        "/soap12",
        { orderId: "123" },
        {},
        { soapHeaders: [typedSoapHeader("Count", 3, { mustUnderstand: true })] },
      ),
    );
    const root = parseXml(lastRequest);
    const countNode = root.children[0]!.children[0]!;
    expect(countNode.local).toBe("Count");
    expect(countNode.text).toBe("3");
    expect(attr(countNode, "mustUnderstand", ENV12)).toBe("true");
  });

  it("rejects unknown or invalid typed SOAP headers and malformed raw headers before network", async () => {
    const before = requests;
    const unknown = await Effect.runPromise(
      invokeOp(opWithHeaders, output, "/", undefined, { soapHeaders: { Missing: "x" } }).pipe(
        Effect.result,
      ),
    );
    expect(Result.isFailure(unknown) && unknown.failure._tag).toBe("InputValidationError");

    const invalidType = await Effect.runPromise(
      invokeOp(opWithHeaders, output, "/", undefined, { soapHeaders: { Count: "not-a-num" } }).pipe(
        Effect.result,
      ),
    );
    expect(Result.isFailure(invalidType) && invalidType.failure._tag).toBe("InputValidationError");

    const malformedRaw = await Effect.runPromise(
      invokeOp(opWithHeaders, output, "/", undefined, {
        soapHeaders: rawSoapHeader("<unclosed>"),
      }).pipe(Effect.result),
    );
    expect(Result.isFailure(malformedRaw) && malformedRaw.failure._tag).toBe(
      "InputValidationError",
    );

    const xmlDeclRaw = await Effect.runPromise(
      invokeOp(opWithHeaders, output, "/", undefined, {
        soapHeaders: rawSoapHeader('<?xml version="1.0"?><x:H xmlns:x="urn:x"/>'),
      }).pipe(Effect.result),
    );
    expect(Result.isFailure(xmlDeclRaw) && xmlDeclRaw.failure._tag).toBe("InputValidationError");

    expect(requests).toBe(before);
  });

  it("accepts declared mandatory response headers and rejects invalid declared header payloads", async () => {
    const ok = await Effect.runPromise(invokeOp(opWithHeaders, output, "/header-declared"));
    expect(ok.orderId).toBe("123");

    const badPayload = await Effect.runPromise(
      invokeOp(opWithHeaders, output, "/header-declared-invalid").pipe(Effect.result),
    );
    expect(Result.isFailure(badPayload) && badPayload.failure._tag).toBe("ResponseDecodeError");
  });
});

describe("One-way operations", () => {
  const voidSchema = Schema.Void;

  it.each(["/oneway-200", "/oneway-202", "/oneway-204", "/oneway-empty-body"])(
    "accepts %s for one-way SOAP 1.1 operation and returns undefined",
    async (path) => {
      const res = await Effect.runPromise(invokeOp(opOneWay, voidSchema, path));
      expect(res).toBeUndefined();
    },
  );

  it("accepts 202 empty body and empty SOAP 1.2 Body for one-way SOAP 1.2 operation", async () => {
    expect(
      await Effect.runPromise(invokeOp(opOneWay12, voidSchema, "/oneway-202")),
    ).toBeUndefined();
    expect(
      await Effect.runPromise(invokeOp(opOneWay12, voidSchema, "/oneway-empty-body-12")),
    ).toBeUndefined();
  });

  it("still detects SOAP 1.1 and 1.2 faults and HTTP errors on one-way operations", async () => {
    const fault11 = await Effect.runPromise(
      invokeOp(opOneWay, voidSchema, "/fault").pipe(Effect.result),
    );
    expect(Result.isFailure(fault11) && fault11.failure._tag).toBe("SoapFault");

    const fault12 = await Effect.runPromise(
      invokeOp(opOneWay12, voidSchema, "/soap12-fault").pipe(Effect.result),
    );
    expect(Result.isFailure(fault12) && fault12.failure._tag).toBe("SoapFault");

    const statusErr = await Effect.runPromise(
      invokeOp(opOneWay, voidSchema, "/status").pipe(Effect.result),
    );
    expect(Result.isFailure(statusErr) && statusErr.failure._tag).toBe("HttpStatusError");

    const malformed = await Effect.runPromise(
      invokeOp(opOneWay, voidSchema, "/xml").pipe(Effect.result),
    );
    expect(Result.isFailure(malformed) && malformed.failure._tag).toBe("ResponseDecodeError");
  });
});

describe("WS-Security UsernameToken", () => {
  it("generates escaped PasswordText UsernameToken without Timestamp by default", async () => {
    const header = await Effect.runPromise(
      wsseUsernameToken({
        username: "alice&bob",
        password: Redacted.make("p@ss<word>"),
      }),
    );
    expect(header._tag).toBe("RawSoapHeader");
    const root = parseXml(header.xml);
    expect(root.namespace).toBe(WSSE_NS);
    expect(root.local).toBe("Security");
    expect(root.children).toHaveLength(1);
    const token = root.children[0]!;
    expect(token.local).toBe("UsernameToken");
    const usernameNode = token.children.find((c) => c.local === "Username")!;
    const passwordNode = token.children.find((c) => c.local === "Password")!;
    expect(usernameNode.text).toBe("alice&bob");
    expect(passwordNode.text).toBe("p@ss<word>");
    expect(attr(passwordNode, "Type")).toBe(WSSE_PASSWORD_TEXT);
  });

  it("generates valid SHA-1 PasswordDigest with Nonce, Created, and Timestamp TTL", async () => {
    const password = "top-secret-password";
    const header1 = await Effect.runPromise(
      wsseUsernameToken({
        username: "service-user",
        password: Redacted.make(password),
        digest: true,
        timestampTtl: "5 minutes",
      }),
    );
    const header2 = await Effect.runPromise(
      wsseUsernameToken({
        username: "service-user",
        password: Redacted.make(password),
        digest: true,
        timestampTtl: Duration.minutes(5),
      }),
    );

    const root = parseXml(header1.xml);
    expect(root.namespace).toBe(WSSE_NS);
    const timestamp = root.children.find((c) => c.namespace === WSU_NS && c.local === "Timestamp")!;
    const tsCreated = timestamp.children.find((c) => c.local === "Created")!.text;
    const tsExpires = timestamp.children.find((c) => c.local === "Expires")!.text;
    expect(Date.parse(tsExpires) - Date.parse(tsCreated)).toBe(5 * 60 * 1000);

    const token = root.children.find(
      (c) => c.namespace === WSSE_NS && c.local === "UsernameToken",
    )!;
    const passwordNode = token.children.find((c) => c.local === "Password")!;
    const nonceNode = token.children.find((c) => c.local === "Nonce")!;
    const createdNode = token.children.find(
      (c) => c.namespace === WSU_NS && c.local === "Created",
    )!;
    expect(attr(passwordNode, "Type")).toBe(WSSE_PASSWORD_DIGEST);
    expect(attr(nonceNode, "EncodingType")).toBe(WSSE_BASE64_ENCODING);

    // Independently verify SHA-1(nonceBytes + UTF8(created) + UTF8(password))
    const nonceBytes = Uint8Array.from(atob(nonceNode.text), (c) => c.charCodeAt(0));
    expect(nonceBytes.byteLength).toBe(16);
    const enc = new TextEncoder();
    const createdBytes = enc.encode(createdNode.text);
    const passBytes = enc.encode(password);
    const combined = new Uint8Array(
      nonceBytes.byteLength + createdBytes.byteLength + passBytes.byteLength,
    );
    combined.set(nonceBytes, 0);
    combined.set(createdBytes, nonceBytes.byteLength);
    combined.set(passBytes, nonceBytes.byteLength + createdBytes.byteLength);
    const expectedHash = new Uint8Array(await crypto.subtle.digest("SHA-1", combined));
    const expectedDigest = btoa(String.fromCharCode(...expectedHash));
    expect(passwordNode.text).toBe(expectedDigest);

    // Nonce should be fresh per call
    const root2 = parseXml(header2.xml);
    const token2 = root2.children.find((c) => c.local === "UsernameToken")!;
    const nonce2 = token2.children.find((c) => c.local === "Nonce")!.text;
    expect(nonce2).not.toBe(nonceNode.text);
  });

  it("integrates with ClientConfig.soapHeaders and InvokeOptions.soapHeaders on wire calls", async () => {
    await Effect.runPromise(
      invokeOp(
        opWithHeaders,
        output,
        "/",
        { orderId: "123" },
        {
          soapHeaders: wsseUsernameToken({
            username: "wsse-client",
            password: Redacted.make("wsse-pass"),
            digest: true,
            timestampTtl: "2 minutes",
          }),
        },
        {
          soapHeaders: [typedSoapHeader("Count", 9)],
        },
      ),
    );
    const root = parseXml(lastRequest);
    const header = root.children[0]!;
    expect(header.local).toBe("Header");
    expect(header.children.some((c) => c.namespace === WSSE_NS && c.local === "Security")).toBe(
      true,
    );
    expect(header.children.some((c) => c.namespace === "urn:headers" && c.local === "Count")).toBe(
      true,
    );
  });

  it("loads a real SOAP 1.2 WSDL with typed headers and one-way operation and invokes end-to-end", async () => {
    const soap12Wsdl = `<?xml version="1.0" encoding="UTF-8"?>
<wsdl:definitions xmlns:wsdl="http://schemas.xmlsoap.org/wsdl/"
  xmlns:soap12="http://schemas.xmlsoap.org/wsdl/soap12/"
  xmlns:xs="http://www.w3.org/2001/XMLSchema"
  xmlns:tns="urn:orders"
  targetNamespace="urn:orders">
  <wsdl:types>
    <xs:schema targetNamespace="urn:orders" elementFormDefault="qualified">
      <xs:element name="TraceId" type="xs:string"/>
      <xs:element name="GetOrder"><xs:complexType><xs:sequence><xs:element name="orderId" type="xs:string"/></xs:sequence></xs:complexType></xs:element>
      <xs:element name="GetOrderResponse"><xs:complexType><xs:sequence><xs:element name="orderId" type="xs:string"/><xs:element name="status" type="xs:string"/><xs:element name="total" type="xs:decimal"/></xs:sequence></xs:complexType></xs:element>
      <xs:element name="Ping"><xs:complexType><xs:sequence><xs:element name="id" type="xs:string"/></xs:sequence></xs:complexType></xs:element>
    </xs:schema>
  </wsdl:types>
  <wsdl:message name="TraceMsg"><wsdl:part name="hdr" element="tns:TraceId"/></wsdl:message>
  <wsdl:message name="GetOrderIn"><wsdl:part name="body" element="tns:GetOrder"/></wsdl:message>
  <wsdl:message name="GetOrderOut"><wsdl:part name="body" element="tns:GetOrderResponse"/></wsdl:message>
  <wsdl:message name="PingIn"><wsdl:part name="body" element="tns:Ping"/></wsdl:message>
  <wsdl:portType name="OrdersPT">
    <wsdl:operation name="GetOrder">
      <wsdl:input message="tns:GetOrderIn"/>
      <wsdl:output message="tns:GetOrderOut"/>
    </wsdl:operation>
    <wsdl:operation name="Ping">
      <wsdl:input message="tns:PingIn"/>
    </wsdl:operation>
  </wsdl:portType>
  <wsdl:binding name="Orders12Binding" type="tns:OrdersPT">
    <soap12:binding style="document" transport="http://schemas.xmlsoap.org/soap/http"/>
    <wsdl:operation name="GetOrder">
      <soap12:operation soapAction="urn:orders/GetOrder"/>
      <wsdl:input>
        <soap12:header message="tns:TraceMsg" part="hdr" use="literal"/>
        <soap12:body use="literal"/>
      </wsdl:input>
      <wsdl:output>
        <soap12:header message="tns:TraceMsg" part="hdr" use="literal"/>
        <soap12:body use="literal"/>
      </wsdl:output>
    </wsdl:operation>
    <wsdl:operation name="Ping">
      <soap12:operation/>
      <wsdl:input><soap12:body use="literal"/></wsdl:input>
    </wsdl:operation>
  </wsdl:binding>
  <wsdl:service name="Orders12">
    <wsdl:port name="Orders12Port" binding="tns:Orders12Binding">
      <soap12:address location="${endpoint}/soap12"/>
    </wsdl:port>
  </wsdl:service>
</wsdl:definitions>`;

    const loaded = await Effect.runPromise(
      load("file:///orders12.wsdl").pipe(
        Effect.provide(memoryLoader({ "file:///orders12.wsdl": soap12Wsdl })),
      ),
    );
    expect(loaded.ports[0]?.diagnostics).toEqual([]);

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* makeClient(loaded);
        const order = yield* client.call(
          "GetOrder",
          { orderId: "123" },
          { soapHeaders: { TraceId: "trace-e2e" } },
        );
        const ping = yield* client.call(
          "Ping",
          { id: "p-1" },
          { endpoint: `${endpoint}/oneway-202` },
        );
        return { order, ping };
      }).pipe(Effect.provide(FetchHttpClient.layer)),
    );
    expect(result.order).toEqual({
      orderId: "123",
      status: "shipped",
      total: "12345678901234567890.001",
    });
    expect(result.ping).toBeUndefined();
    expect(lastHeaders["content-type"]).toBe("application/soap+xml; charset=utf-8");
  });
});
