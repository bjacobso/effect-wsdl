import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { Duration, Effect, Redacted, Result, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { afterAll, beforeAll, expect, it } from "vitest";
import { load, memoryLoader } from "../src/index.js";
import type { Contract } from "../src/model/index.js";
import { makeClient, WSSE_NS, wsseUsernameToken } from "../src/runtime/index.js";
import { ENV12, parseXml } from "../src/xml.js";

const wsdl = await readFile(new URL("./fixtures/orders.wsdl", import.meta.url), "utf8");
const contract = await Effect.runPromise(
  load("file:///orders.wsdl").pipe(Effect.provide(memoryLoader({ "file:///orders.wsdl": wsdl }))),
);
it("reflects native schemas and rejects unknown operations without sending a request", async () => {
  const client = await Effect.runPromise(
    makeClient(contract).pipe(Effect.provide(FetchHttpClient.layer)),
  );
  expect(client.service).toBe("{urn:orders}Orders");
  expect([...client.operations.keys()]).toEqual(["GetOrder"]);
  const operation = client.operations.get("GetOrder")!;
  expect(Schema.is(operation.inputSchema)({ orderId: "1" })).toBe(true);
  expect(Schema.is(operation.inputSchema)({ orderId: 1 })).toBe(false);
  const missing = await Effect.runPromise(client.call("constructor", {}).pipe(Effect.result));
  expect(Result.isFailure(missing) && missing.failure._tag).toBe("UnknownOperationError");
  const invalid = await Effect.runPromise(
    client.call("GetOrder", { orderId: 1 }).pipe(Effect.result),
  );
  expect(Result.isFailure(invalid) && invalid.failure._tag).toBe("InputValidationError");
});
it("rejects ambiguous and unsupported ports consistently with generation", async () => {
  const ambiguous = {
    ...contract,
    ports: [...contract.ports, { ...contract.ports[0]!, name: "Other" }],
  };
  await expect(
    Effect.runPromise(makeClient(ambiguous).pipe(Effect.provide(FetchHttpClient.layer))),
  ).rejects.toThrow("Ambiguous");
  expect(
    (
      await Effect.runPromise(
        makeClient(ambiguous, { port: "Other" }).pipe(Effect.provide(FetchHttpClient.layer)),
      )
    ).port,
  ).toBe("Other");
  await expect(
    Effect.runPromise(
      makeClient(contract, { service: "missing" }).pipe(Effect.provide(FetchHttpClient.layer)),
    ),
  ).rejects.toThrow("No matching");
});

let server: Server;
let baseUrl: string;
let capturedPath = "";
let capturedHeaders: Record<string, string | string[] | undefined> = {};
let capturedBody = "";

beforeAll(async () => {
  server = createServer(async (req, res) => {
    capturedPath = req.url ?? "";
    capturedHeaders = { ...req.headers };
    let body = "";
    for await (const chunk of req) {
      body += chunk;
    }
    capturedBody = body;
    res.setHeader("content-type", "text/xml");
    if (req.url === "/slow") return;
    if (req.url === "/soap12") {
      res.setHeader("content-type", "application/soap+xml; charset=utf-8");
      res.end(
        `<e:Envelope xmlns:e="${ENV12}"><e:Header><h:TraceId xmlns:h="urn:headers" e:mustUnderstand="true">ok-12</h:TraceId></e:Header><e:Body><o:GetOrderResponse xmlns:o="urn:orders"><o:orderId>123</o:orderId><o:status>shipped</o:status><o:total>10.00</o:total></o:GetOrderResponse></e:Body></e:Envelope>`,
      );
      return;
    }
    if (req.url === "/oneway") {
      res.statusCode = 202;
      res.end("");
      return;
    }
    if (req.url === "/oneway-fault") {
      res.statusCode = 500;
      res.setHeader("content-type", "application/soap+xml; charset=utf-8");
      res.end(
        `<e:Envelope xmlns:e="${ENV12}"><e:Body><e:Fault><e:Code><e:Value>e:Sender</e:Value></e:Code><e:Reason><e:Text xml:lang="en">Rejected</e:Text></e:Reason></e:Fault></e:Body></e:Envelope>`,
      );
      return;
    }
    res.end(
      '<e:Envelope xmlns:e="http://schemas.xmlsoap.org/soap/envelope/"><e:Body><o:GetOrderResponse xmlns:o="urn:orders"><o:orderId>123</o:orderId><o:status>shipped</o:status><o:total>10.00</o:total></o:GetOrderResponse></e:Body></e:Envelope>',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing server address");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

it("supports Duration timeout, Effectful/Redacted headers, and per-call options on RuntimeClient", async () => {
  let calls = 0;
  const client = await Effect.runPromise(
    makeClient(contract, {
      endpoint: `${baseUrl}/default`,
      timeout: Duration.seconds(5),
      headers: Effect.sync(() => ({
        Authorization: Redacted.make(`Bearer token-${++calls}`),
        "X-Client": "dynamic",
      })),
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );

  const first = await Effect.runPromise(client.call("GetOrder", { orderId: "1" }));
  expect(first).toEqual({ orderId: "123", status: "shipped", total: "10.00" });
  expect(capturedPath).toBe("/default");
  expect(capturedHeaders.authorization).toBe("Bearer token-1");
  expect(capturedHeaders["x-client"]).toBe("dynamic");

  const second = await Effect.runPromise(
    client.call(
      "GetOrder",
      { orderId: "2" },
      {
        endpoint: `${baseUrl}/override`,
        headers: { "X-Call": Redacted.make("per-call-secret") },
      },
    ),
  );
  expect(second).toEqual({ orderId: "123", status: "shipped", total: "10.00" });
  expect(capturedPath).toBe("/override");
  expect(capturedHeaders.authorization).toBe("Bearer token-2");
  expect(capturedHeaders["x-call"]).toBe("per-call-secret");

  const timedOut = await Effect.runPromise(
    client
      .call("GetOrder", { orderId: "3" }, { endpoint: `${baseUrl}/slow`, timeout: "40 millis" })
      .pipe(Effect.result),
  );
  expect(Result.isFailure(timedOut) && timedOut.failure._tag).toBe("TimeoutError");
});

it("reflects and invokes SOAP 1.2, typed/WS-Security headers, and one-way operations on RuntimeClient", async () => {
  const basePort = contract.ports[0]!;
  const baseOp = basePort.operations[0]!;
  const traceHeader = {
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
  const soap12Contract: Contract = {
    ...contract,
    types: {
      ...contract.types,
      "{http://www.w3.org/2001/XMLSchema}string": { kind: "primitive", primitive: "string" },
    },
    ports: [
      {
        ...basePort,
        soapVersion: "1.2",
        operations: [
          {
            ...baseOp,
            soapVersion: "1.2",
            inputHeaders: [traceHeader],
            outputHeaders: [traceHeader],
          },
          {
            name: "NotifyOrder",
            action: "urn:orders/NotifyOrder",
            input: baseOp.input,
            faults: baseOp.faults,
            soapVersion: "1.2",
            oneWay: true,
          },
        ],
      },
    ],
  };

  const client = await Effect.runPromise(
    makeClient(soap12Contract, {
      endpoint: `${baseUrl}/soap12`,
      soapHeaders: wsseUsernameToken({
        username: "dyn-user",
        password: Redacted.make("dyn-pass"),
        digest: true,
        timestampTtl: "1 minute",
      }),
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );

  expect([...client.operations.keys()]).toEqual(["GetOrder", "NotifyOrder"]);
  expect(Schema.is(client.operations.get("NotifyOrder")!.outputSchema)(undefined)).toBe(true);

  const order = await Effect.runPromise(
    client.call("GetOrder", { orderId: "1" }, { soapHeaders: { TraceId: "dyn-trace" } }),
  );
  expect(order).toEqual({ orderId: "123", status: "shipped", total: "10.00" });
  expect(capturedHeaders["content-type"]).toBe(
    'application/soap+xml; charset=utf-8; action="urn:orders/GetOrder"',
  );
  expect(capturedHeaders.soapaction).toBeUndefined();
  const reqXml = parseXml(capturedBody);
  expect(reqXml.namespace).toBe(ENV12);
  const headerChildren = reqXml.children[0]!.children;
  expect(headerChildren.some((c) => c.namespace === WSSE_NS && c.local === "Security")).toBe(true);
  expect(headerChildren.some((c) => c.namespace === "urn:headers" && c.local === "TraceId")).toBe(
    true,
  );

  const oneWayRes = await Effect.runPromise(
    client.call("NotifyOrder", { orderId: "1" }, { endpoint: `${baseUrl}/oneway` }),
  );
  expect(oneWayRes).toBeUndefined();

  const oneWayFault = await Effect.runPromise(
    client
      .call("NotifyOrder", { orderId: "1" }, { endpoint: `${baseUrl}/oneway-fault` })
      .pipe(Effect.result),
  );
  expect(Result.isFailure(oneWayFault) && oneWayFault.failure._tag).toBe("SoapFault");
});
