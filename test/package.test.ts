import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const exec = promisify(execFile);
it("installs the tarball, generates and compiles a consumer, and exercises public exports", async () => {
  const pkgVersion: string = JSON.parse(await readFile(resolve("package.json"), "utf8")).version;
  const temp = await mkdtemp(join(tmpdir(), "effect-wsdl-consumer-"));
  try {
    await exec("npm", ["pack", "--ignore-scripts", "--pack-destination", temp], {
      cwd: resolve("."),
      timeout: 30000,
    });
    await writeFile(join(temp, "package.json"), JSON.stringify({ type: "module", private: true }));
    await exec(
      "npm",
      [
        "install",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        `./effect-wsdl-${pkgVersion}.tgz`,
        "effect@4.2.0",
        "typescript@5.9.3",
        "@types/node@22.19.15",
      ],
      { cwd: temp, timeout: 120000 },
    );
    const cli = join(temp, "node_modules/effect-wsdl/dist/cli/index.js");
    expect(
      (
        await exec(join(temp, "node_modules/.bin/effect-wsdl"), ["--version"], { cwd: temp })
      ).stdout.trim(),
    ).toBe(pkgVersion);
    const fixture = resolve("test/fixtures/orders.wsdl");
    const run = (...args: string[]) => exec(process.execPath, [cli, ...args], { cwd: temp });
    expect(JSON.parse((await run("inspect", fixture, "--json")).stdout).services[0].name).toBe(
      "{urn:orders}Orders",
    );
    await run("generate", fixture, "--out", "generated");
    await run("generate", fixture, "--out", "generated", "--check");
    await expect(run("--bad-argument")).rejects.toMatchObject({ code: 2 });
    await writeFile(join(temp, "generated/client.ts"), "stale");
    await expect(run("generate", fixture, "--out", "generated", "--check")).rejects.toMatchObject({
      code: 3,
    });
    await run("generate", fixture, "--out", "generated");
    await run("generate", resolve("test/fixtures/parcels.wsdl"), "--out", "parcels");
    await writeFile(
      join(temp, "consumer.ts"),
      `
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Effect, Layer, Result } from "effect";
import { FetchHttpClient, HttpRouter, HttpServer } from "effect/http";
import { load, memoryLoader, makeClient } from "effect-wsdl";
import { makeHttpApi } from "effect-wsdl/http-api";
import { makeSoapServer, SoapServerFault } from "effect-wsdl/server";
import { OrdersClient, GetOrderInput } from "./generated/index.js";
import { OrdersClientMock } from "./generated/testing.js";
import { declaredFault } from "effect-wsdl/testing";
import { Schema } from "effect";
import { XmlAny } from "effect-wsdl/runtime";
import { ParcelsClientMock } from "./parcels/testing.js";
import { ParcelsClient } from "./parcels/index.js";
const contract = await Effect.runPromise(load("file:///orders.wsdl").pipe(Effect.provide(memoryLoader({ "file:///orders.wsdl": ${JSON.stringify(await readFile(fixture, "utf8"))} }))));
assert.equal(Schema.is(GetOrderInput)({ orderId: "123" }), true);
assert.equal(Schema.is(GetOrderInput)({ orderId: 123 }), false);
assert.equal(Schema.is(GetOrderInput)({ orderId: "123", extra: true }), false);
const jsonSchema = Schema.toStandardJSONSchemaV1(GetOrderInput)["~standard"].jsonSchema.input({ target: "draft-2020-12" });
assert.equal((jsonSchema as { type?: string }).type, "object");
const server = createServer(async (req, res) => {
  let body = ""; for await (const chunk of req) body += chunk;
  assert.equal(req.headers.soapaction, '"urn:orders/GetOrder"');
  const missing = body.includes("missing");
  res.statusCode = missing ? 500 : 200;
  res.end('<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>' + (missing
    ? '<s:Fault><faultcode>s:Client</faultcode><faultstring>Missing</faultstring><detail><OrderNotFound xmlns="urn:orders"><orderId>missing</orderId></OrderNotFound></detail></s:Fault>'
    : '<GetOrderResponse xmlns="urn:orders"><orderId>123</orderId><status>shipped</status><total>1.00</total></GetOrderResponse>') + '</s:Body></s:Envelope>');
});
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
const address = server.address(); if (!address || typeof address === "string") throw new Error("Missing address");
try {
  const config = { endpoint: "http://127.0.0.1:" + address.port };
  const result = await Effect.runPromise(Effect.gen(function* () {
    const client = yield* OrdersClient.make(config);
    const success = yield* client.getOrder({ orderId: "123" });
    const fault = yield* client.getOrder({ orderId: "missing" }).pipe(Effect.result);
    return { success, fault };
  }).pipe(Effect.provide(FetchHttpClient.layer)));
  assert.equal(result.success.status, "shipped");
  assert.ok(Result.isFailure(result.fault));
  if (Result.isFailure(result.fault) && result.fault.failure._tag === "SoapFault") {
    assert.equal(result.fault.failure.detail._tag, "OrderNotFound");
    if (result.fault.failure.detail._tag === "OrderNotFound") assert.equal(result.fault.failure.detail.value.orderId, "missing");
  } else throw new Error("Expected declared fault");
  const viaLayer = await Effect.runPromise(Effect.gen(function* () { const client = yield* OrdersClient; return yield* client.getOrder({ orderId: "123" }); }).pipe(Effect.provide(OrdersClient.layer(config)), Effect.provide(FetchHttpClient.layer)));
  assert.equal(viaLayer.total, "1.00");
  const viaMock = await Effect.runPromise(Effect.gen(function* () { const client = yield* OrdersClient; return yield* client.getOrder({ orderId: "mock-1" }); }).pipe(Effect.provide(OrdersClient.layerTest({ getOrder: (input) => Effect.succeed({ orderId: input.orderId, status: "pending" as const, total: "9.99" }) }))));
  assert.equal(viaMock.status, "pending");
  const wireMock = OrdersClientMock.make({
    getOrder: ({ orderId }) => orderId === "missing"
      ? Effect.fail(declaredFault("OrderNotFound", { orderId }))
      : Effect.succeed(OrdersClientMock.sample("getOrder", { orderId })),
  });
  const viaWire = await Effect.runPromise(Effect.gen(function* () {
    const client = yield* OrdersClient;
    const ok = yield* client.getOrder({ orderId: "wire-1" });
    const fault = yield* client.getOrder({ orderId: "missing" }).pipe(Effect.flip);
    return { ok, fault };
  }).pipe(Effect.provide(wireMock.layer)));
  assert.equal(viaWire.ok.orderId, "wire-1");
  assert.ok(viaWire.fault._tag === "SoapFault" && viaWire.fault.detail._tag === "OrderNotFound");
  assert.equal(wireMock.callsTo("getOrder")[0]?.httpHeaders["soapaction"], '"urn:orders/GetOrder"');
  const dynamic = await Effect.runPromise(makeClient(contract, config).pipe(Effect.provide(FetchHttpClient.layer)));
  const direct = await Effect.runPromise(dynamic.call("GetOrder", { orderId: "123" }));
  assert.ok(Schema.is(Schema.Struct({ orderId: Schema.String, status: Schema.String, total: Schema.String }))(direct));
  const bridge = await Effect.runPromise(makeHttpApi(contract, { client: config }));
  assert.ok(bridge.openApi.paths["/soap/GetOrder"]);
  const web = HttpRouter.toWebHandler(bridge.layer.pipe(Layer.provide(FetchHttpClient.layer), Layer.provide(HttpServer.layerServices)));
  try {
    const response = await web.handler(new Request("http://rest.test/soap/GetOrder", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ orderId: "123" }) }));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { orderId: "123", status: "shipped", total: "1.00" });
  } finally { await web.dispose(); }
  const soapServer = await Effect.runPromise(makeSoapServer(contract, {
    GetOrder: (input: { orderId: string }) =>
      input.orderId === "missing"
        ? Effect.fail(new SoapServerFault({ fault: "OrderNotFound", detail: { orderId: input.orderId }, message: "Missing" }))
        : Effect.succeed({ orderId: input.orderId, status: "shipped", total: "2.50" }),
  }));
  const inMemoryResult = await Effect.runPromise(Effect.gen(function* () {
    const client = yield* OrdersClient.make({ endpoint: "http://in-memory.test/soap" });
    const ok = yield* client.getOrder({ orderId: "456" });
    const fault = yield* client.getOrder({ orderId: "missing" }).pipe(Effect.result);
    return { ok, fault };
  }).pipe(Effect.provide(soapServer.toHttpClientLayer())));
  assert.equal(inMemoryResult.ok.total, "2.50");
  assert.ok(Result.isFailure(inMemoryResult.fault));
  if (Result.isFailure(inMemoryResult.fault) && inMemoryResult.fault.failure._tag === "SoapFault") {
    assert.equal(inMemoryResult.fault.failure.detail._tag, "OrderNotFound");
    if (inMemoryResult.fault.failure.detail._tag === "OrderNotFound") {
      assert.equal(inMemoryResult.fault.failure.detail.value.orderId, "missing");
    }
  } else throw new Error("Expected declared fault from SoapServer");
} finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
const b = XmlAny.namespace("urn:b");
const box: XmlAny.Element = b("Box", { id: "1" }, ["a", XmlAny.element("Lid")]);
assert.deepEqual(XmlAny.xml\`<Box xmlns="urn:b" id=\${"1"}>\${"a"}<Lid xmlns=""/></Box>\`, box);
assert.equal(XmlAny.child(box, "Lid")._tag, "Some");
assert.equal(XmlAny.toString(box), '<Box xmlns="urn:b" id="1">a<Lid xmlns=""/></Box>');
const parcels = ParcelsClientMock.make({ send: (input) => Effect.succeed(input) });
const echoed = await Effect.runPromise(Effect.gen(function* () { const client = yield* ParcelsClient; return yield* client.send({ $any: [box] }); }).pipe(Effect.provide(parcels.layer)));
assert.deepEqual(echoed.$any, [box]);
console.log("consumer passed");
`,
    );
    await exec(
      process.execPath,
      [
        join(temp, "node_modules/typescript/bin/tsc"),
        "--strict",
        "--noUncheckedIndexedAccess",
        "--exactOptionalPropertyTypes",
        "--skipLibCheck",
        "--target",
        "ES2022",
        "--module",
        "NodeNext",
        "--outDir",
        "compiled",
        "consumer.ts",
      ],
      { cwd: temp },
    );
    expect(
      (await exec(process.execPath, ["compiled/consumer.js"], { cwd: temp })).stdout,
    ).toContain("consumer passed");
    const runtime = await readFile(
      join(temp, "node_modules/effect-wsdl/dist/runtime/index.js"),
      "utf8",
    );
    expect(runtime).not.toMatch(/node:fs|loader|generate\.js|server|testing/);
    const installedPkg = JSON.parse(
      await readFile(join(temp, "node_modules/effect-wsdl/package.json"), "utf8"),
    ) as { dependencies?: Record<string, string> };
    expect(Object.keys(installedPkg.dependencies ?? {})).toEqual([]);
    await expect(run("inspect", "missing.wsdl")).rejects.toMatchObject({ code: 1 });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}, 180000);
