import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { type Context, Effect, type Layer, Result } from "effect";
import {
  FetchHttpClient,
  type HttpClient,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { afterAll, describe, expect, it } from "vitest";
import { writeOutput } from "../src/cli/output.js";
import { generate, load, makeClient, memoryLoader } from "../src/index.js";
import {
  type ClientConfig,
  type OperationError,
  rawSoapHeader,
  SoapFault,
  typedSoapHeader,
} from "../src/runtime/index.js";
import {
  makeSoapServer,
  ServerConstructionError,
  SoapServerFault,
  soapResponse,
} from "../src/server/index.js";
import { ENV, ENV12, parseXml } from "../src/xml.js";

const exec = promisify(execFile);

const ordersWsdl = await readFile(new URL("./fixtures/orders.wsdl", import.meta.url), "utf8");
const ordersContract = await Effect.runPromise(
  load("file:///orders.wsdl").pipe(
    Effect.provide(memoryLoader({ "file:///orders.wsdl": ordersWsdl })),
  ),
);

const soap12Wsdl = `<?xml version="1.0" encoding="UTF-8"?>
<wsdl:definitions xmlns:wsdl="http://schemas.xmlsoap.org/wsdl/"
  xmlns:soap12="http://schemas.xmlsoap.org/wsdl/soap12/"
  xmlns:xs="http://www.w3.org/2001/XMLSchema"
  xmlns:tns="urn:ping12"
  targetNamespace="urn:ping12">
  <wsdl:types>
    <xs:schema targetNamespace="urn:ping12" elementFormDefault="qualified">
      <xs:element name="TraceHeader">
        <xs:complexType>
          <xs:sequence>
            <xs:element name="traceId" type="xs:string"/>
          </xs:sequence>
        </xs:complexType>
      </xs:element>
      <xs:element name="ResponseMeta">
        <xs:complexType>
          <xs:sequence>
            <xs:element name="serverId" type="xs:string"/>
          </xs:sequence>
        </xs:complexType>
      </xs:element>
      <xs:element name="Ping">
        <xs:complexType>
          <xs:sequence>
            <xs:element name="message" type="xs:string"/>
            <xs:element name="count" type="xs:int"/>
          </xs:sequence>
        </xs:complexType>
      </xs:element>
      <xs:element name="PingResponse">
        <xs:complexType>
          <xs:sequence>
            <xs:element name="reply" type="xs:string"/>
          </xs:sequence>
        </xs:complexType>
      </xs:element>
      <xs:element name="PingFault">
        <xs:complexType>
          <xs:sequence>
            <xs:element name="reason" type="xs:string"/>
          </xs:sequence>
        </xs:complexType>
      </xs:element>
      <xs:element name="Notify">
        <xs:complexType>
          <xs:sequence>
            <xs:element name="event" type="xs:string"/>
          </xs:sequence>
        </xs:complexType>
      </xs:element>
    </xs:schema>
  </wsdl:types>
  <wsdl:message name="TraceHeaderMsg"><wsdl:part name="header" element="tns:TraceHeader"/></wsdl:message>
  <wsdl:message name="ResponseMetaMsg"><wsdl:part name="header" element="tns:ResponseMeta"/></wsdl:message>
  <wsdl:message name="PingIn"><wsdl:part name="body" element="tns:Ping"/></wsdl:message>
  <wsdl:message name="PingOut"><wsdl:part name="body" element="tns:PingResponse"/></wsdl:message>
  <wsdl:message name="PingFaultMsg"><wsdl:part name="fault" element="tns:PingFault"/></wsdl:message>
  <wsdl:message name="NotifyIn"><wsdl:part name="body" element="tns:Notify"/></wsdl:message>
  <wsdl:portType name="PingPortType">
    <wsdl:operation name="Ping">
      <wsdl:input message="tns:PingIn"/>
      <wsdl:output message="tns:PingOut"/>
      <wsdl:fault name="PingFault" message="tns:PingFaultMsg"/>
    </wsdl:operation>
    <wsdl:operation name="Notify">
      <wsdl:input message="tns:NotifyIn"/>
    </wsdl:operation>
  </wsdl:portType>
  <wsdl:binding name="PingSoap12Binding" type="tns:PingPortType">
    <soap12:binding style="document" transport="http://schemas.xmlsoap.org/soap/http"/>
    <wsdl:operation name="Ping">
      <soap12:operation soapAction="urn:ping12/Ping"/>
      <wsdl:input>
        <soap12:header message="tns:TraceHeaderMsg" part="header" use="literal"/>
        <soap12:body use="literal"/>
      </wsdl:input>
      <wsdl:output>
        <soap12:header message="tns:ResponseMetaMsg" part="header" use="literal"/>
        <soap12:body use="literal"/>
      </wsdl:output>
      <wsdl:fault name="PingFault">
        <soap12:fault name="PingFault" use="literal"/>
      </wsdl:fault>
    </wsdl:operation>
    <wsdl:operation name="Notify">
      <soap12:operation soapAction="urn:ping12/Notify"/>
      <wsdl:input>
        <soap12:body use="literal"/>
      </wsdl:input>
    </wsdl:operation>
  </wsdl:binding>
  <wsdl:service name="PingService">
    <wsdl:port name="PingSoap12" binding="tns:PingSoap12Binding">
      <soap12:address location="http://localhost:8080/soap12/ping"/>
    </wsdl:port>
  </wsdl:service>
</wsdl:definitions>`;

const soap12Contract = await Effect.runPromise(
  load("file:///ping12.wsdl").pipe(
    Effect.provide(memoryLoader({ "file:///ping12.wsdl": soap12Wsdl })),
  ),
);

async function startNodeServer(
  handler: (request: Request) => Promise<Response>,
): Promise<{ readonly server: Server; readonly url: string }> {
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const v of value) headers.append(key, v);
      } else {
        headers.set(key, value);
      }
    }
    const body = Buffer.concat(chunks);
    const webRequest = new Request(`http://127.0.0.1${req.url ?? "/"}`, {
      method: req.method ?? "POST",
      headers,
      ...(req.method !== "GET" && req.method !== "HEAD" ? { body } : {}),
    });
    const webResponse = await handler(webRequest);
    const resHeaders: Record<string, string> = {};
    webResponse.headers.forEach((v, k) => {
      resHeaders[k] = v;
    });
    res.writeHead(webResponse.status, resHeaders);
    const resBody = Buffer.from(await webResponse.arrayBuffer());
    res.end(resBody);
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Failed to bind server");
  return { server, url: `http://127.0.0.1:${address.port}/soap` };
}

const serversToClose: Server[] = [];
afterAll(async () => {
  for (const s of serversToClose) {
    s.closeAllConnections();
    await new Promise<void>((resolveClose) => s.close(() => resolveClose()));
  }
});

describe("makeSoapServer construction", () => {
  it("fails with ServerConstructionError for unknown handlers and invalid limits", async () => {
    const unknownOp = await Effect.runPromise(
      makeSoapServer(ordersContract, {
        DoesNotExist: () => Effect.succeed({}),
      }).pipe(Effect.result),
    );
    expect(Result.isFailure(unknownOp)).toBe(true);
    if (Result.isFailure(unknownOp)) {
      expect(unknownOp.failure).toBeInstanceOf(ServerConstructionError);
      expect(unknownOp.failure.message).toContain("Unknown SOAP operation handler");
    }

    const badMaxBytes = await Effect.runPromise(
      makeSoapServer(ordersContract, {}, { maxRequestBytes: 0 }).pipe(Effect.result),
    );
    expect(Result.isFailure(badMaxBytes)).toBe(true);
    if (Result.isFailure(badMaxBytes)) {
      expect(badMaxBytes.failure).toBeInstanceOf(ServerConstructionError);
    }

    const badDepth = await Effect.runPromise(
      makeSoapServer(ordersContract, {}, { maxXmlDepth: -5 }).pipe(Effect.result),
    );
    expect(Result.isFailure(badDepth)).toBe(true);
    if (Result.isFailure(badDepth)) {
      expect(badDepth.failure).toBeInstanceOf(ServerConstructionError);
    }
  });
});

describe("SOAP 1.1 server round-trip (in-memory HttpClient)", () => {
  it("handles success, declared faults, custom faults, and unexpected errors safely", async () => {
    const server = await Effect.runPromise(
      makeSoapServer(ordersContract, {
        GetOrder: (input: { readonly orderId: string }) => {
          if (input.orderId === "missing") {
            return Effect.fail(
              new SoapServerFault({
                fault: "OrderNotFound",
                detail: { orderId: "missing" },
                message: "Order was not found",
              }),
            );
          }
          if (input.orderId === "custom-fault") {
            return Effect.fail(
              new SoapServerFault({
                code: "Client",
                message: "Custom validation error",
              }),
            );
          }
          if (input.orderId === "boom-error") {
            return Effect.fail(new Error("SECRET_DB_PASSWORD_LEAK"));
          }
          if (input.orderId === "boom-defect") {
            return Effect.die(new Error("SECRET_STACK_TRACE_LEAK"));
          }
          return Effect.succeed({
            orderId: input.orderId,
            status: "shipped",
            total: "99.95",
          });
        },
      }),
    );

    const program = Effect.gen(function* () {
      const client = yield* makeClient(ordersContract);

      const ok = yield* client.call("GetOrder", { orderId: "ord-42" });
      expect(ok).toEqual({ orderId: "ord-42", status: "shipped", total: "99.95" });

      const declaredFault = yield* client
        .call("GetOrder", { orderId: "missing" })
        .pipe(Effect.result);
      expect(Result.isFailure(declaredFault)).toBe(true);
      if (Result.isFailure(declaredFault)) {
        expect(declaredFault.failure).toBeInstanceOf(SoapFault);
        const f = declaredFault.failure as SoapFault<{
          readonly _tag: string;
          readonly value: unknown;
        }>;
        expect(f.code).toBe(`{${ENV}}Client`);
        expect(f.message).toBe("Order was not found");
        expect(f.detail).toEqual({ _tag: "OrderNotFound", value: { orderId: "missing" } });
      }

      const customFault = yield* client
        .call("GetOrder", { orderId: "custom-fault" })
        .pipe(Effect.result);
      expect(Result.isFailure(customFault)).toBe(true);
      if (Result.isFailure(customFault)) {
        expect(customFault.failure).toBeInstanceOf(SoapFault);
        const f = customFault.failure as SoapFault;
        expect(f.code).toBe(`{${ENV}}Client`);
        expect(f.message).toBe("Custom validation error");
        expect(f.detail).toEqual({ _tag: "UnknownFault", xmlName: null });
      }

      for (const badId of ["boom-error", "boom-defect"]) {
        const unexpected = yield* client.call("GetOrder", { orderId: badId }).pipe(Effect.result);
        expect(Result.isFailure(unexpected)).toBe(true);
        if (Result.isFailure(unexpected)) {
          expect(unexpected.failure).toBeInstanceOf(SoapFault);
          const f = unexpected.failure as SoapFault;
          expect(f.code).toBe(`{${ENV}}Server`);
          expect(f.message).toBe("Internal server error");
          expect(f.message).not.toContain("SECRET_");
          expect(f.detail).toEqual({ _tag: "UnknownFault", xmlName: null });
        }
      }
    }).pipe(Effect.provide(server.toHttpClientLayer()));

    await Effect.runPromise(program);
  });
});

describe("SOAP 1.2 server round-trip (headers, faults, one-way 202)", () => {
  it("supports SOAP 1.2 success, typed headers, declared faults, and one-way 202 Accepted", async () => {
    const receivedEvents: string[] = [];
    const seenTraceIds: string[] = [];

    const server = await Effect.runPromise(
      makeSoapServer(soap12Contract, {
        Ping: (input: { readonly message: string; readonly count: number }, ctx) => {
          const trace = ctx.headers.TraceHeader as { readonly traceId: string } | undefined;
          if (trace) seenTraceIds.push(trace.traceId);
          if (input.message === "fail") {
            return Effect.fail(
              new SoapServerFault({
                fault: "PingFault",
                detail: { reason: "Rejected ping" },
                message: "Ping failed",
                subcode: "s:BadPing",
              }),
            );
          }
          return Effect.succeed(
            soapResponse(
              { reply: `${input.message} x${input.count}` },
              { headers: { ResponseMeta: { serverId: "srv-12" } } },
            ),
          );
        },
        Notify: (input: { readonly event: string }) =>
          Effect.sync(() => {
            receivedEvents.push(input.event);
          }),
      }),
    );

    expect(server.soapVersion).toBe("1.2");

    const program = Effect.gen(function* () {
      const client = yield* makeClient(soap12Contract);

      const ok = yield* client.call(
        "Ping",
        { message: "hello", count: 3 },
        {
          soapHeaders: [
            typedSoapHeader("TraceHeader", { traceId: "tr-99" }, { mustUnderstand: true }),
          ],
        },
      );
      expect(ok).toEqual({ reply: "hello x3" });
      expect(seenTraceIds).toEqual(["tr-99"]);

      const faultRes = yield* client
        .call("Ping", { message: "fail", count: 1 })
        .pipe(Effect.result);
      expect(Result.isFailure(faultRes)).toBe(true);
      if (Result.isFailure(faultRes)) {
        expect(faultRes.failure).toBeInstanceOf(SoapFault);
        const f = faultRes.failure as SoapFault<{
          readonly _tag: string;
          readonly value: unknown;
        }>;
        expect(f.code).toBe(`{${ENV12}}Sender`);
        expect(f.subcode).toBe(`{${ENV12}}BadPing`);
        expect(f.message).toBe("Ping failed");
        expect(f.detail).toEqual({ _tag: "PingFault", value: { reason: "Rejected ping" } });
      }

      const oneWay = yield* client.call("Notify", { event: "order.created" });
      expect(oneWay).toBeUndefined();
      expect(receivedEvents).toEqual(["order.created"]);
    }).pipe(Effect.provide(server.toHttpClientLayer()));

    await Effect.runPromise(program);

    // Verify raw HTTP 202 response for one-way operation
    const oneWayReq = new Request("http://localhost/soap12/ping", {
      method: "POST",
      headers: {
        "content-type": 'application/soap+xml; charset=utf-8; action="urn:ping12/Notify"',
      },
      body: `<s:Envelope xmlns:s="${ENV12}"><s:Body><Notify xmlns="urn:ping12"><event>raw.event</event></Notify></s:Body></s:Envelope>`,
    });
    const oneWayRes = await server.handleWebRequest(oneWayReq);
    expect(oneWayRes.status).toBe(202);
    expect(await oneWayRes.text()).toBe("");
    expect(receivedEvents).toEqual(["order.created", "raw.event"]);
  });

  it("rejects unrecognized mustUnderstand headers in SOAP 1.2 and allows understoodHeaders", async () => {
    const server = await Effect.runPromise(
      makeSoapServer(
        soap12Contract,
        {
          Ping: (input: { readonly message: string; readonly count: number }) =>
            Effect.succeed({ reply: `${input.message}:${input.count}` }),
        },
        { understoodHeaders: ["{urn:custom}AllowedHeader"] },
      ),
    );

    const program = Effect.gen(function* () {
      const client = yield* makeClient(soap12Contract);

      // Unrecognized mandatory header -> MustUnderstand fault
      const rejected = yield* client
        .call(
          "Ping",
          { message: "hi", count: 1 },
          {
            soapHeaders: [
              rawSoapHeader(
                `<x:Unknown xmlns:x="urn:unknown" xmlns:s="${ENV12}" s:mustUnderstand="true"/>`,
              ),
            ],
          },
        )
        .pipe(Effect.result);
      expect(Result.isFailure(rejected)).toBe(true);
      if (Result.isFailure(rejected)) {
        expect(rejected.failure).toBeInstanceOf(SoapFault);
        expect((rejected.failure as SoapFault).code).toBe(`{${ENV12}}MustUnderstand`);
      }

      // Header listed in understoodHeaders -> succeeds
      const allowed = yield* client.call(
        "Ping",
        { message: "hi", count: 2 },
        {
          soapHeaders: [
            rawSoapHeader(
              `<x:AllowedHeader xmlns:x="urn:custom" xmlns:s="${ENV12}" s:mustUnderstand="true"/>`,
            ),
          ],
        },
      );
      expect(allowed).toEqual({ reply: "hi:2" });
    }).pipe(Effect.provide(server.toHttpClientLayer()));

    await Effect.runPromise(program);
  });
});

describe("Generated client round-trip (in-memory & real node:http)", () => {
  it("calls makeSoapServer via both toHttpClientLayer() and real node:http server", async () => {
    const generated = await Effect.runPromise(generate(ordersContract));
    const temp = await mkdtemp(join(tmpdir(), "wsdl-server-gen-"));
    try {
      await writeFile(
        join(temp, "package.json"),
        JSON.stringify({ type: "module", private: true }),
      );
      await mkdir(join(temp, "node_modules"));
      await symlink(resolve("node_modules/effect"), join(temp, "node_modules/effect"));
      await symlink(resolve("."), join(temp, "node_modules/effect-wsdl"));
      const srcDir = join(temp, "gen");
      await writeOutput(srcDir, generated);
      await exec(
        process.execPath,
        [
          resolve("node_modules/typescript/bin/tsc"),
          "--strict",
          "--noUncheckedIndexedAccess",
          "--exactOptionalPropertyTypes",
          "--skipLibCheck",
          "--target",
          "ES2022",
          "--module",
          "NodeNext",
          "--moduleResolution",
          "NodeNext",
          "--outDir",
          join(temp, "out"),
          join(srcDir, "index.ts"),
        ],
        { cwd: temp },
      );

      type OrderOut = {
        readonly orderId: string;
        readonly status: "pending" | "shipped";
        readonly total: string;
      };
      type OrderFault = {
        readonly _tag: "OrderNotFound";
        readonly value: { readonly orderId: string };
      };
      type OrdersShape = {
        readonly getOrder: (input: {
          readonly orderId: string;
        }) => Effect.Effect<OrderOut, OperationError<OrderFault>>;
      };
      type OrdersService = Context.Service<unknown, OrdersShape> & {
        readonly layer: (
          config?: ClientConfig,
        ) => Layer.Layer<unknown, never, HttpClient.HttpClient>;
      };

      const mod = await import(pathToFileURL(join(temp, "out/index.js")).href);
      const OrdersClient = mod.OrdersClient as OrdersService;

      const soapServer = await Effect.runPromise(
        makeSoapServer(ordersContract, {
          GetOrder: (input: { readonly orderId: string }) =>
            input.orderId === "404"
              ? Effect.fail(
                  new SoapServerFault({
                    fault: "OrderNotFound",
                    detail: { orderId: "404" },
                    message: "Missing order",
                  }),
                )
              : Effect.succeed({
                  orderId: input.orderId,
                  status: "pending",
                  total: "12.34",
                }),
        }),
      );

      // 1. In-memory zero-socket HttpClient layer
      const inMemory = await Effect.runPromise(
        Effect.gen(function* () {
          const orders = yield* OrdersClient;
          const ok = yield* orders.getOrder({ orderId: "mem-1" });
          const missing = yield* orders.getOrder({ orderId: "404" }).pipe(Effect.result);
          return { ok, missing };
        }).pipe(
          Effect.provide(OrdersClient.layer()),
          Effect.provide(soapServer.toHttpClientLayer()),
        ),
      );
      expect(inMemory.ok).toEqual({ orderId: "mem-1", status: "pending", total: "12.34" });
      expect(Result.isFailure(inMemory.missing)).toBe(true);
      if (Result.isFailure(inMemory.missing)) {
        expect(inMemory.missing.failure._tag).toBe("SoapFault");
        expect((inMemory.missing.failure as SoapFault<OrderFault>).detail).toEqual({
          _tag: "OrderNotFound",
          value: { orderId: "404" },
        });
      }

      // 2. Real node:http server + FetchHttpClient
      const started = await startNodeServer(soapServer.handleWebRequest);
      serversToClose.push(started.server);

      const overHttp = await Effect.runPromise(
        Effect.gen(function* () {
          const orders = yield* OrdersClient;
          const ok = yield* orders.getOrder({ orderId: "tcp-1" });
          const missing = yield* orders.getOrder({ orderId: "404" }).pipe(Effect.result);
          return { ok, missing };
        }).pipe(
          Effect.provide(OrdersClient.layer({ endpoint: started.url })),
          Effect.provide(FetchHttpClient.layer),
        ),
      );
      expect(overHttp.ok).toEqual({ orderId: "tcp-1", status: "pending", total: "12.34" });
      expect(Result.isFailure(overHttp.missing)).toBe(true);
      if (Result.isFailure(overHttp.missing)) {
        expect(overHttp.missing.failure._tag).toBe("SoapFault");
        expect((overHttp.missing.failure as SoapFault<OrderFault>).detail).toEqual({
          _tag: "OrderNotFound",
          value: { orderId: "404" },
        });
      }
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("Protocol validation, security limits, and httpApp", () => {
  it("enforces maxRequestBytes (413), malformed XML, invalid input, mustUnderstand, SOAPAction, and version mismatch", async () => {
    const server = await Effect.runPromise(
      makeSoapServer(
        ordersContract,
        {
          GetOrder: (input: { readonly orderId: string }) =>
            Effect.succeed({ orderId: input.orderId, status: "shipped", total: "1.00" }),
        },
        { maxRequestBytes: 512 },
      ),
    );

    // 405 Method Not Allowed for GET
    const getRes = await server.handleWebRequest(
      new Request("http://localhost/soap", { method: "GET" }),
    );
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("allow")).toBe("POST");

    // 413 Payload Too Large (exceeds 512 bytes)
    const tooLargeRes = await server.handleWebRequest(
      new Request("http://localhost/soap", {
        method: "POST",
        headers: { "content-type": "text/xml; charset=utf-8" },
        body: "x".repeat(600),
      }),
    );
    expect(tooLargeRes.status).toBe(413);

    // Invalid UTF-8 -> 500 Client fault
    const badUtf8Res = await server.handleWebRequest(
      new Request("http://localhost/soap", {
        method: "POST",
        headers: { "content-type": "text/xml; charset=utf-8" },
        body: new Uint8Array([0xff, 0xfe, 0xfd]),
      }),
    );
    expect(badUtf8Res.status).toBe(500);
    expect(await badUtf8Res.text()).toContain("s:Client");

    // Malformed XML -> 500 Client fault
    const malformedRes = await server.handleWebRequest(
      new Request("http://localhost/soap", {
        method: "POST",
        headers: { "content-type": "text/xml; charset=utf-8" },
        body: "<broken>",
      }),
    );
    expect(malformedRes.status).toBe(500);
    const malformedXml = await malformedRes.text();
    expect(malformedXml).toContain("s:Client");
    expect(malformedXml).toContain("Malformed XML");

    // Invalid input (missing required orderId element) -> 500 Client fault
    const invalidInputRes = await server.handleWebRequest(
      new Request("http://localhost/soap", {
        method: "POST",
        headers: {
          "content-type": "text/xml; charset=utf-8",
          SOAPAction: '"urn:orders/GetOrder"',
        },
        body: `<s:Envelope xmlns:s="${ENV}"><s:Body><GetOrder xmlns="urn:orders"/></s:Body></s:Envelope>`,
      }),
    );
    expect(invalidInputRes.status).toBe(500);
    expect(await invalidInputRes.text()).toContain("s:Client");

    // SOAPAction mismatch -> 500 Client fault
    const wrongActionRes = await server.handleWebRequest(
      new Request("http://localhost/soap", {
        method: "POST",
        headers: {
          "content-type": "text/xml; charset=utf-8",
          SOAPAction: '"urn:orders/WrongAction"',
        },
        body: `<s:Envelope xmlns:s="${ENV}"><s:Body><GetOrder xmlns="urn:orders"><orderId>1</orderId></GetOrder></s:Body></s:Envelope>`,
      }),
    );
    expect(wrongActionRes.status).toBe(500);
    const wrongActionText = await wrongActionRes.text();
    expect(wrongActionText).toContain("s:Client");
    expect(wrongActionText).toContain("SOAPAction mismatch");

    // SOAP 1.1 mustUnderstand="1" on unrecognized header -> 500 MustUnderstand fault
    const muRes = await server.handleWebRequest(
      new Request("http://localhost/soap", {
        method: "POST",
        headers: {
          "content-type": "text/xml; charset=utf-8",
          SOAPAction: '"urn:orders/GetOrder"',
        },
        body: `<s:Envelope xmlns:s="${ENV}"><s:Header><x:Sec xmlns:x="urn:sec" s:mustUnderstand="1"/></s:Header><s:Body><GetOrder xmlns="urn:orders"><orderId>1</orderId></GetOrder></s:Body></s:Envelope>`,
      }),
    );
    expect(muRes.status).toBe(500);
    expect(await muRes.text()).toContain("s:MustUnderstand");

    // SOAP 1.1 mustUnderstand="0" on unrecognized header -> 200 OK
    const muZeroRes = await server.handleWebRequest(
      new Request("http://localhost/soap", {
        method: "POST",
        headers: {
          "content-type": "text/xml; charset=utf-8",
          SOAPAction: '"urn:orders/GetOrder"',
        },
        body: `<s:Envelope xmlns:s="${ENV}"><s:Header><x:Sec xmlns:x="urn:sec" s:mustUnderstand="0"/></s:Header><s:Body><GetOrder xmlns="urn:orders"><orderId>1</orderId></GetOrder></s:Body></s:Envelope>`,
      }),
    );
    expect(muZeroRes.status).toBe(200);

    // SOAP 1.2 envelope sent to SOAP 1.1 server -> 500 VersionMismatch fault
    const versionRes = await server.handleWebRequest(
      new Request("http://localhost/soap", {
        method: "POST",
        headers: { "content-type": "application/soap+xml; charset=utf-8" },
        body: `<s:Envelope xmlns:s="${ENV12}"><s:Body><GetOrder xmlns="urn:orders"><orderId>1</orderId></GetOrder></s:Body></s:Envelope>`,
      }),
    );
    expect(versionRes.status).toBe(500);
    expect(await versionRes.text()).toContain("s:VersionMismatch");
  });

  it("exposes an Effect httpApp compatible with HttpServerRequest / HttpServerResponse", async () => {
    const server = await Effect.runPromise(
      makeSoapServer(ordersContract, {
        GetOrder: (input: { readonly orderId: string }) =>
          Effect.succeed({ orderId: input.orderId, status: "shipped", total: "5.00" }),
      }),
    );

    const webReq = new Request("http://localhost/soap", {
      method: "POST",
      headers: {
        "content-type": "text/xml; charset=utf-8",
        SOAPAction: '"urn:orders/GetOrder"',
      },
      body: `<s:Envelope xmlns:s="${ENV}"><s:Body><GetOrder xmlns="urn:orders"><orderId>app-1</orderId></GetOrder></s:Body></s:Envelope>`,
    });

    const serverRes = await Effect.runPromise(
      server.httpApp.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(webReq),
        ),
      ),
    );
    expect(serverRes.status).toBe(200);
    const webRes = HttpServerResponse.toWeb(serverRes);
    const xml = await webRes.text();
    const parsed = parseXml(xml);
    expect(parsed.namespace).toBe(ENV);
    expect(xml).toContain("app-1");
  });
});
