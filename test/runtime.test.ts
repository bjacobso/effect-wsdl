import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { Duration, Effect, Fiber, Metric, Redacted, Result, Schema, Tracer } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { load, memoryLoader } from "../src/index.js";
import {
  type ClientConfig,
  HttpStatusError,
  InputValidationError,
  type InvokeOptions,
  invoke,
  isRetryable,
  ResponseDecodeError,
  SoapFault,
  schemaFor,
  soapDurationMs,
  soapFaultsTotal,
  soapRequestsTotal,
  TimeoutError,
  TransportError,
} from "../src/runtime/index.js";

const wsdl = await readFile(new URL("./fixtures/orders.wsdl", import.meta.url), "utf8");
const contract = await Effect.runPromise(
  load("file:///orders.wsdl").pipe(Effect.provide(memoryLoader({ "file:///orders.wsdl": wsdl }))),
);
const op = contract.ports[0]!.operations[0]!;
const envelope = (body: string, header = "") =>
  `<e:Envelope xmlns:e="http://schemas.xmlsoap.org/soap/envelope/">${header}<e:Body>${body}</e:Body></e:Envelope>`;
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
