import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { Duration, Effect, Redacted, Result, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { afterAll, beforeAll, expect, it } from "vitest";
import { load, memoryLoader } from "../src/index.js";
import { makeClient } from "../src/runtime/index.js";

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

beforeAll(async () => {
  server = createServer(async (req, res) => {
    capturedPath = req.url ?? "";
    capturedHeaders = { ...req.headers };
    for await (const _chunk of req) {
      // drain body
    }
    res.setHeader("content-type", "text/xml");
    if (req.url === "/slow") return;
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
