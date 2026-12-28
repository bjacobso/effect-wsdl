import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { Effect, Layer, Result } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { rolldown } from "rolldown";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli/index.js";
import { writeOutput } from "../src/cli/output.js";
import { makeHttpApi } from "../src/http-api/index.js";
import { jsonReflection } from "../src/http-api/json.js";
import { generate, inspect, load, makeClient, memoryLoader } from "../src/index.js";
import { decodeElement, encodeElement } from "../src/runtime/codec.js";
import { makeSoapServer } from "../src/server/index.js";
import { declaredFault, makeRuntimeMock } from "../src/testing/index.js";
import { sampleElement } from "../src/testing/sample.js";
import { parseXml } from "../src/xml.js";

const exec = promisify(execFile);
const fixture = resolve("test/fixtures/memberships.wsdl");
const wsdl = await readFile(fixture, "utf8");
const parse = (text: string) =>
  Effect.runPromise(
    load("https://fixtures.test/m.wsdl").pipe(
      Effect.provide(memoryLoader({ "https://fixtures.test/m.wsdl": text })),
    ),
  );
const swap = (from: string, to: string, text = wsdl): string => {
  expect(text).toContain(from);
  return text.replace(from, to);
};
const contract = await parse(wsdl);
const port = contract.ports[0]!;
const enroll = port.operations.find((o) => o.name === "Enroll_Member")!;
const plain = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value, (_, v: unknown) => (typeof v === "bigint" ? String(v) : v)));
const supported = { skipUnsupported: true } as const;

/** Captures the outgoing request and answers with a hand-written envelope. */
const respond = (xml: string, status = 200) => {
  const requests: { url: string; headers: Record<string, string>; body: string }[] = [];
  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) => {
      const body =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
      requests.push({ url: url.toString(), headers: { ...request.headers }, body });
      return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(xml, { status })));
    }),
  );
  return { requests, layer };
};
const envelope = (body: string, ns = "http://schemas.xmlsoap.org/soap/envelope/") =>
  `<e:Envelope xmlns:e="${ns}"><e:Body>${body}</e:Body></e:Envelope>`;
const enrolled =
  '<Enrolled xmlns="urn:memberships"><Member>M-000001</Member><Address><Box>7</Box><City>Oslo</City></Address></Enrolled>';
const input = { Card: "C-1", Branch: "Main" };

describe("placeholder endpoints", () => {
  it("loads and requires an endpoint before constructing a runtime client or bridge", async () => {
    expect(port.endpoint).toBe("Memberships");
    expect(port.endpointRequired).toBe(true);
    const { layer, requests } = respond(envelope(enrolled));
    const failure = await Effect.runPromise(
      makeClient(contract, supported).pipe(Effect.provide(layer), Effect.flip),
    );
    expect(failure._tag).toBe("ClientConstructionError");
    expect(failure.message).toContain('"Memberships" is not an absolute URL');
    const bridge = await Effect.runPromise(makeHttpApi(contract, supported).pipe(Effect.flip));
    expect(bridge.message).toContain("not an absolute URL");
    expect(requests).toEqual([]);
  });

  it.each(["", "Orders", "/soap/orders", "REPLACE_ME"])(
    "treats %j as a placeholder",
    async (at) => {
      const c = await parse(swap('location="Memberships"', `location="${at}"`));
      expect(c.ports[0]!.endpointRequired).toBe(true);
    },
  );

  it.each(["ftp://host.test/x", "http://user:pw@host.test/", "http://[bad"])(
    "still rejects %j",
    async (at) => {
      const c = await parse(swap('location="Memberships"', `location="${at}"`));
      expect(c.ports[0]!.operations).toEqual([]);
      expect(c.ports[0]!.diagnostics[0]!.operation).toBeUndefined();
    },
  );

  it("makes the generated endpoint option required unless generation supplies one", async () => {
    const without = await Effect.runPromise(generate(contract, supported));
    expect(without.files["client.ts"]).toContain(
      "make = (config: ClientConfig & { readonly endpoint: string })",
    );
    const withEndpoint = await Effect.runPromise(
      generate(contract, { ...supported, endpoint: "https://host.test/soap" }),
    );
    expect(withEndpoint.files["client.ts"]).toContain("make = (config: ClientConfig = {})");
    expect(withEndpoint.files["client.ts"]).toContain('"https://host.test/soap"');
    await expect(
      Effect.runPromise(generate(contract, { ...supported, endpoint: "Memberships" })),
    ).rejects.toThrow("not an absolute URL");
  });
});

describe("absent soapAction", () => {
  const call = async (text: string, ns?: string) => {
    const http = respond(envelope(enrolled, ns));
    const c = await parse(text);
    await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* makeClient(c, { ...supported, endpoint: "https://host.test/soap" });
        return yield* client.call("Enroll_Member", input);
      }).pipe(Effect.provide(http.layer)),
    );
    return http.requests[0]!;
  };
  it("sends a quoted empty SOAPAction for absent and empty SOAP 1.1 actions", async () => {
    for (const text of [
      wsdl,
      wsdl.replaceAll("<soap:operation ", '<soap:operation soapAction="" '),
    ])
      expect((await call(text)).headers.soapaction).toBe('""');
  });
  it("omits the action parameter for SOAP 1.2", async () => {
    const request = await call(
      wsdl.replace(
        'xmlns:soap="http://schemas.xmlsoap.org/wsdl/soap/"',
        'xmlns:soap="http://schemas.xmlsoap.org/wsdl/soap12/"',
      ),
      "http://www.w3.org/2003/05/soap-envelope",
    );
    expect(request.headers["content-type"]).toBe("application/soap+xml; charset=utf-8");
    expect(request.headers.soapaction).toBeUndefined();
  });
  it("accepts missing, empty, and vendor-specific action headers on the server", async () => {
    const server = await Effect.runPromise(
      makeSoapServer(
        contract,
        { Enroll_Member: () => Effect.succeed({ Member: "M-000001" }) },
        supported,
      ),
    );
    const body = envelope(
      '<Enroll xmlns="urn:memberships"><Card>C</Card><Branch>B</Branch></Enroll>',
    );
    for (const headers of [{}, { SOAPAction: '""' }, { SOAPAction: '"Enroll"' }]) {
      const response = await server.handleWebRequest(
        new Request("http://s.test", { method: "POST", body, headers }),
      );
      expect(response.status).toBe(200);
    }
  });
});

describe("faults declared without a binding", () => {
  const fault = async (detail: string) => {
    const http = respond(
      envelope(
        `<e:Fault><faultcode>e:Client</faultcode><faultstring>no</faultstring><detail>${detail}</detail></e:Fault>`,
      ),
      500,
    );
    return Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* makeClient(contract, {
          ...supported,
          endpoint: "https://host.test/soap",
        });
        return yield* client.call("Enroll_Member", input).pipe(Effect.flip);
      }).pipe(Effect.provide(http.layer)),
    );
  };
  it("keeps them, marked unbound, and decodes their detail", async () => {
    expect(enroll.faults.map((f) => [f.name, f.unbound])).toEqual([
      ["Rejected_Fault", undefined],
      ["Denied_Fault", true],
    ]);
    expect(
      await fault('<Denied xmlns="urn:memberships"><Realm>staff</Realm></Denied>'),
    ).toMatchObject({
      _tag: "SoapFault",
      detail: { _tag: "Denied_Fault", value: { Realm: "staff" } },
    });
  });
  it("falls back to UnknownFault only when an unbound detail does not match", async () => {
    expect(await fault('<Denied xmlns="urn:memberships"><Other/></Denied>')).toMatchObject({
      _tag: "SoapFault",
      detail: { _tag: "UnknownFault", xmlName: "{urn:memberships}Denied" },
    });
    expect(await fault('<Rejected xmlns="urn:memberships"><Other/></Rejected>')).toMatchObject({
      _tag: "ResponseDecodeError",
    });
  });
  it("rejects duplicate declarations, duplicate bindings, and undeclared bindings", async () => {
    const declaration = '<wsdl:fault name="Denied_Fault" message="tns:DeniedMsg"/>';
    const binding =
      '<wsdl:fault name="Rejected_Fault"><soap:fault name="Rejected_Fault" use="literal"/></wsdl:fault>';
    for (const [from, to, message] of [
      [declaration, declaration + declaration, "Duplicate fault"],
      [binding, binding + binding, "Duplicate fault"],
      [binding, binding.replaceAll("Rejected_Fault", "Other"), "Fault declaration not found"],
    ] as const) {
      const c = await parse(swap(from, to));
      expect(c.ports[0]!.diagnostics.map((d) => [d.operation, d.message])).toContainEqual([
        "Enroll_Member",
        expect.stringContaining(message),
      ]);
    }
  });
});

describe("choices nested in sequences", () => {
  const xml = (content: string) => `<Enroll xmlns="urn:memberships">${content}</Enroll>`;
  const sponsor = (content: string) => xml(`<Sponsor>${content}</Sponsor><Branch>B</Branch>`);
  it.each<[string, unknown, string]>([
    [
      "first branch",
      { Note: "n", Card: "c", Branch: "B" },
      xml("<Note>n</Note><Card>c</Card><Branch>B</Branch>"),
    ],
    [
      "repeated branch",
      { Email: ["a", "b"], Branch: "B" },
      xml("<Email>a</Email><Email>b</Email><Branch>B</Branch>"),
    ],
    [
      "sequence branch",
      { Sponsor: { Street: "s", City: "c" }, Branch: "B" },
      sponsor("<Street>s</Street><City>c</City>"),
    ],
    [
      "sequence branch with optional member",
      { Sponsor: { Street: "s", Unit: "u", City: "c" }, Branch: "B" },
      sponsor("<Street>s</Street><Unit>u</Unit><City>c</City>"),
    ],
    ["omitted optional choice", { Sponsor: { City: "c" }, Branch: "B" }, sponsor("<City>c</City>")],
  ])("maps the %s to independent XML in both directions", (_, value, expected) => {
    const canonical = (n: ReturnType<typeof parseXml>): unknown => [
      n.namespace,
      n.local,
      n.text,
      n.children.map(canonical),
    ];
    expect(plain(decodeElement(enroll.input, parseXml(expected), contract.types))).toEqual(value);
    expect(canonical(parseXml(encodeElement(enroll.input, value, contract.types)))).toEqual(
      canonical(parseXml(expected)),
    );
  });
  it("orders elements by schema position, not property order", () => {
    const text = encodeElement(enroll.input, { Branch: "B", Card: "c", Note: "n" }, contract.types);
    expect(parseXml(text).children.map((n) => n.local)).toEqual(["Note", "Card", "Branch"]);
  });
  it.each<[string, unknown, string]>([
    ["no branch", { Branch: "B" }, xml("<Branch>B</Branch>")],
    [
      "two branches",
      { Card: "c", Email: ["a"], Branch: "B" },
      xml("<Card>c</Card><Email>a</Email><Branch>B</Branch>"),
    ],
    [
      "both nested branches",
      { Sponsor: { Street: "s", Box: 1, City: "c" }, Branch: "B" },
      sponsor("<Street>s</Street><Box>1</Box><City>c</City>"),
    ],
    [
      "an incomplete sequence branch",
      { Sponsor: { Unit: "u", City: "c" }, Branch: "B" },
      sponsor("<Unit>u</Unit><City>c</City>"),
    ],
  ])("rejects %s when encoding, decoding, and reflecting JSON", (_, value, text) => {
    expect(() => encodeElement(enroll.input, value, contract.types)).toThrow("choice branch");
    expect(() => decodeElement(enroll.input, parseXml(text), contract.types)).toThrow(
      "choice branch",
    );
    expect(() => jsonReflection(contract.types).fromJson(enroll.input, value)).toThrow();
  });
  it("rejects a branch placed out of sequence and an empty repeated branch", () => {
    expect(() =>
      decodeElement(
        enroll.input,
        parseXml(xml("<Branch>B</Branch><Card>c</Card>")),
        contract.types,
      ),
    ).toThrow("sequence order");
    expect(() => encodeElement(enroll.input, { Email: [], Branch: "B" }, contract.types)).toThrow(
      "choice branch",
    );
  });
  it("publishes branch exclusivity in OpenAPI", async () => {
    const bridge = await Effect.runPromise(
      makeHttpApi(contract, { ...supported, client: { endpoint: "https://host.test/soap" } }),
    );
    const text = JSON.stringify(bridge.openApi);
    expect(text).toContain(
      '{"required":["Card"],"not":{"anyOf":[{"required":["Email"]},{"required":["Sponsor"]}]}}',
    );
    expect(bridge.routes.map((r) => r.operation)).toEqual(["Enroll_Member", "Cancel_Member"]);
  });
  it("bounds combinations and keeps repeated compositors unsupported", async () => {
    const groups = Array.from(
      { length: 9 },
      (_, i) =>
        `<xs:choice><xs:element name="a${i}" type="xs:int"/><xs:element name="b${i}" type="xs:int"/></xs:choice>`,
    ).join("");
    for (const [from, to, message] of [
      ['<xs:element name="Note" type="xs:string" minOccurs="0"/>', groups, "combinations"],
      ["<xs:choice>", '<xs:choice maxOccurs="2">', "Repeated choice"],
      [
        '<xs:sequence><xs:element name="Street"',
        '<xs:sequence minOccurs="0"><xs:element name="Street"',
        "Sequence occurrence",
      ],
    ] as const) {
      const c = await parse(swap(from, to));
      const enrollDiagnostic = c.ports[0]!.diagnostics.find((d) => d.operation === "Enroll_Member");
      expect(enrollDiagnostic?.message).toContain(message);
    }
  });
  it("extends content containing choices", async () => {
    const c = await parse(
      swap(
        '<xs:element name="Sponsor" type="tns:Postal"/>',
        '<xs:element name="Sponsor" type="tns:Foreign"/>',
        swap(
          '<xs:element name="Enrolled">',
          '<xs:complexType name="Foreign"><xs:complexContent><xs:extension base="tns:Postal"><xs:sequence><xs:element name="Country" type="xs:string"/></xs:sequence></xs:extension></xs:complexContent></xs:complexType><xs:element name="Enrolled">',
        ),
      ),
    );
    const element = c.ports[0]!.operations[0]!.input;
    const ok = { Sponsor: { Box: 1, City: "c", Country: "n" }, Branch: "B" };
    expect(
      parseXml(encodeElement(element, ok, c.types)).children[0]!.children.map((n) => n.local),
    ).toEqual(["Box", "City", "Country"]);
    expect(() =>
      encodeElement(
        element,
        { Sponsor: { Box: 1, Street: "s", City: "c", Country: "n" }, Branch: "B" },
        c.types,
      ),
    ).toThrow("choice branch");
  });
});

describe("responses with an empty Body", () => {
  const cancel = async (xml: string) => {
    const http = respond(xml);
    return Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* makeClient(contract, {
          ...supported,
          endpoint: "https://host.test/soap",
        });
        return yield* client.call("Cancel_Member", { Member: "m" }).pipe(Effect.result);
      }).pipe(Effect.provide(http.layer)),
    );
  };
  it("returns undefined and rejects an unexpected payload", async () => {
    expect(Result.isSuccess(await cancel(envelope("")))).toBe(true);
    const unexpected = await cancel(envelope("<x/>"));
    expect(Result.isFailure(unexpected) && unexpected.failure._tag).toBe("ResponseDecodeError");
  });
  it("is served as an envelope rather than a one-way acknowledgement", async () => {
    const server = await Effect.runPromise(
      makeSoapServer(contract, { Cancel_Member: () => Effect.void }, supported),
    );
    const response = await server.handleWebRequest(
      new Request("http://s.test", {
        method: "POST",
        body: envelope('<Cancel xmlns="urn:memberships"><Member>m</Member></Cancel>'),
      }),
    );
    expect(response.status).toBe(200);
    const body = parseXml(await response.text()).children[0]!;
    expect([body.local, body.children]).toEqual(["Body", []]);
  });
});

describe("unsupported operations", () => {
  it("disables only the operations that reach the construct", () => {
    const summary = inspect(contract).services[0]!.ports[0]!;
    expect(summary.supported).toBe(false);
    expect(summary.operations).toEqual(["Enroll_Member", "Cancel_Member"]);
    expect(summary.diagnostics).toMatchObject([
      { operation: "Archive_Members", message: "Unsupported list" },
    ]);
  });
  it("replays the original cause for later operations, including through recursion", async () => {
    const unsupported =
      '<xs:element name="Codes"><xs:simpleType><xs:list itemType="xs:string"/></xs:simpleType></xs:element>';
    // Postal fails after its member Nested, which refers back to Postal, has resolved.
    const broken = swap(
      '<xs:element name="City" type="xs:string"/>',
      '<xs:element name="Inner" type="tns:Nested" minOccurs="0"/><xs:element name="Marks"><xs:simpleType><xs:list itemType="xs:string"/></xs:simpleType></xs:element>',
      swap(
        '<xs:element name="Enrolled">',
        '<xs:complexType name="Nested"><xs:sequence><xs:element name="Outer" type="tns:Postal" minOccurs="0"/></xs:sequence></xs:complexType><xs:element name="Enrolled">',
      ),
    );
    for (const type of ["Postal", "Nested"]) {
      const c = await parse(
        swap(unsupported, `<xs:element name="Place" type="tns:${type}"/>`, broken),
      );
      expect(c.ports[0]!.diagnostics.map((d) => [d.operation, d.message])).toEqual([
        ["Enroll_Member", "Unsupported list"],
        ["Archive_Members", "Unsupported list"],
      ]);
      expect(c.ports[0]!.operations.map((o) => o.name)).toEqual(["Cancel_Member"]);
    }
  });
  it("fails strictly by default and accepts explicit subsets", async () => {
    await expect(Effect.runPromise(generate(contract))).rejects.toThrow(
      "Unsupported list (operation Archive_Members)",
    );
    await expect(
      Effect.runPromise(generate(contract, { operations: ["Archive_Members"] })),
    ).rejects.toThrow("Unsupported list");
    await expect(
      Effect.runPromise(generate(contract, { operations: ["Missing"] })),
    ).rejects.toThrow("unknown: Missing");
    const one = await Effect.runPromise(generate(contract, { operations: ["Cancel_Member"] }));
    expect(one.files["schemas.ts"]).not.toContain("Postal");
    expect(one.files["metadata.ts"]).not.toContain("Enroll");
    expect(JSON.parse(one.files["effect-wsdl.manifest.json"]!).operations).toEqual([
      "Cancel_Member",
    ]);
  });
  it("exposes the same choices on the CLI", async () => {
    const temp = await mkdtemp(join(tmpdir(), "wsdl-subset-"));
    try {
      const run = (...args: string[]) =>
        main(["generate", fixture, "--out", join(temp, "out"), ...args]);
      expect(await run()).toBe(1);
      expect(await run("--skip-unsupported")).toBe(0);
      expect(await run("--operation", "Cancel_Member", "--endpoint", "https://h.test/")).toBe(0);
      expect(await readFile(join(temp, "out/client.ts"), "utf8")).toContain('"https://h.test/"');
      expect(await run("--operation", "Archive_Members")).toBe(1);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
});

describe("mocks", () => {
  it("derives minimal valid samples and honours overrides", () => {
    expect(sampleElement(enroll.output!, contract.types)).toEqual({ Member: "samplexx" });
    expect(sampleElement(enroll.input, contract.types)).toEqual({
      Card: "sample",
      Branch: "sample",
    });
    expect(sampleElement(enroll.input, contract.types, { Email: ["a"] })).toEqual({
      Email: ["a"],
      Branch: "sample",
    });
    expect(() => sampleElement(enroll.output!, contract.types, { Member: "short" })).toThrow(
      "minLength",
    );
  });
  it("explains values it cannot derive", async () => {
    const c = await parse(
      swap('<xs:minLength value="8"/>', '<xs:pattern value="[0-9]{3}-[A-Z]"/>'),
    );
    expect(() => sampleElement(c.ports[0]!.operations[0]!.output!, c.types)).toThrow(
      "Cannot derive a sample string for Enrolled/Member",
    );
  });
  it("mocks a runtime contract without an endpoint and records requests", async () => {
    const mock = await Effect.runPromise(
      makeRuntimeMock(
        contract,
        {
          Enroll_Member: (request: { Card?: string }) =>
            request.Card === "bad"
              ? Effect.fail(declaredFault("Denied_Fault", { Realm: "r" }, { message: "denied" }))
              : Effect.succeed({ Member: "short" }),
        },
        { ...supported, client: { soapHeaders: { Request_Context: { Trace: "t" } } } },
      ),
    );
    const call = (operation: string, value: unknown) =>
      Effect.runPromise(mock.client.call(operation, value).pipe(Effect.flip));
    expect(await call("Enroll_Member", { Card: "bad", Branch: "B" })).toMatchObject({
      _tag: "SoapFault",
      message: "denied",
      detail: { _tag: "Denied_Fault", value: { Realm: "r" } },
    });
    expect(await call("Enroll_Member", input)).toMatchObject({
      message: expect.stringContaining("invalid response: Value shorter than minLength"),
    });
    expect(mock.calls).toHaveLength(2);
    expect(plain(mock.calls[0]!.soapHeaders)).toEqual({ Request_Context: { Trace: "t" } });
    const failure = await Effect.runPromise(
      makeRuntimeMock(contract, { Missing: () => Effect.void }, supported).pipe(Effect.flip),
    );
    expect(failure.message).toContain("Missing");
  });

  it("type-checks and runs the generated mock, outside the client's bundle", async () => {
    const temp = await mkdtemp(join(tmpdir(), "wsdl-mock-"));
    try {
      await writeFile(join(temp, "package.json"), JSON.stringify({ type: "module" }));
      await mkdir(join(temp, "node_modules"));
      await symlink(resolve("node_modules/effect"), join(temp, "node_modules/effect"));
      await symlink(resolve("."), join(temp, "node_modules/effect-wsdl"));
      await writeOutput(join(temp, "gen"), await Effect.runPromise(generate(contract, supported)));
      await writeFile(
        join(temp, "consumer.ts"),
        `
import assert from "node:assert/strict";
import { Effect } from "effect";
import { declaredFault, soapResponse } from "effect-wsdl/testing";
import { MembershipsClient } from "./use.js";
import { MembershipsClientMock } from "./gen/testing.js";

const mock = MembershipsClientMock.make(
  {
    enroll_Member: (input) => {
      const card: string | undefined = input.Card;
      if (card === "typed") return Effect.fail({ _tag: "Rejected_Fault", value: { Reason: "r" } });
      if (card === "helper") return Effect.fail(declaredFault("Denied_Fault", { Realm: "x" }, { message: "stop" }));
      return Effect.succeed(soapResponse(MembershipsClientMock.sample("enroll_Member", { Member: "M-" + input.Branch })));
    },
  },
  { client: { headers: { Authorization: "Bearer t" } } },
);
const program = Effect.gen(function* () {
  const client = yield* MembershipsClient;
  const ok = yield* client.enroll_Member({ Card: "c", Branch: "Central" }, { soapHeaders: { Request_Context: { Trace: "1" } } });
  const typed = yield* client.enroll_Member({ Card: "typed", Branch: "b" }).pipe(Effect.flip);
  const helper = yield* client.enroll_Member({ Card: "helper", Branch: "b" }).pipe(Effect.flip);
  const unmocked = yield* client.cancel_Member({ Member: "m" }).pipe(Effect.flip);
  return { ok, typed, helper, unmocked };
});
const r = await Effect.runPromise(program.pipe(Effect.provide(mock.layer)));
assert.equal(r.ok.Member, "M-Central");
assert.ok(r.typed._tag === "SoapFault" && r.typed.detail._tag === "Rejected_Fault" && r.typed.detail.value.Reason === "r");
assert.ok(r.helper._tag === "SoapFault" && r.helper.detail._tag === "Denied_Fault" && r.helper.message === "stop");
assert.ok(r.unmocked._tag === "SoapFault");
assert.equal(r.unmocked.message, "MembershipsClient.cancel_Member is not mocked");
assert.equal(mock.calls.length, 4);
const [first] = mock.callsTo("enroll_Member");
assert.ok(first);
const branch: string = first.input.Branch;
assert.equal(branch, "Central");
assert.equal(first.httpHeaders["authorization"], "Bearer t");
assert.equal(first.httpHeaders["soapaction"], '""');
assert.deepEqual(JSON.parse(JSON.stringify(first.soapHeaders)), { Request_Context: { Trace: "1" } });
assert.match(first.requestXml, /Central/);
await Effect.runPromise(Effect.gen(function* () {
  yield* (yield* MembershipsClient).cancel_Member({ Member: "m" });
}).pipe(Effect.provide(MembershipsClientMock.layer({ cancel_Member: () => Effect.void }))));

// @ts-expect-error wrong output type
MembershipsClientMock.layer({ enroll_Member: () => Effect.succeed({ Member: 1 }) });
// @ts-expect-error undeclared fault
MembershipsClientMock.layer({ enroll_Member: () => Effect.fail({ _tag: "Nope", value: {} }) });
// @ts-expect-error unknown operation
assert.throws(() => MembershipsClientMock.make({ missing: () => Effect.void }));
console.log("mock passed");
`,
      );
      await writeFile(
        join(temp, "use.ts"),
        `
import { Schema } from "effect";
import { MembershipsClient, Enroll, Postal } from "./gen/index.js";
export { MembershipsClient };
const is = Schema.is(Enroll);
const samples: ReadonlyArray<readonly [boolean, unknown]> = [
  [true, { Card: "c", Branch: "b" }],
  [true, { Email: ["a"], Branch: "b" }],
  [false, { Email: [], Branch: "b" }],
  [false, { Branch: "b" }],
  [false, { Card: "c", Email: ["a"], Branch: "b" }],
  [false, { Sponsor: { Unit: "u", City: "c" }, Branch: "b" }],
  [true, { Sponsor: { City: "c" }, Branch: "b" }],
];
for (const [expected, value] of samples)
  if (is(value) !== expected) throw new Error("schema disagrees for " + JSON.stringify(value));
const json = JSON.stringify(Schema.toJsonSchemaDocument(Enroll));
if (!json.includes('{"required":["Card"],"not"')) throw new Error("missing exclusivity: " + json);
export const one: Enroll = { Card: "c", Branch: "b" };
export const street: Postal = { Street: "s", Unit: "u", City: "c" };
// @ts-expect-error a branch is required
export const none: Enroll = { Branch: "b" };
// @ts-expect-error branches are exclusive
export const both: Enroll = { Card: "c", Email: ["a"], Branch: "b" };
// @ts-expect-error a sequence branch keeps its required members
export const unit: Postal = { Unit: "u", City: "c" };
// @ts-expect-error the published address is a placeholder
export const layer = () => MembershipsClient.layer();
`,
      );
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
          "--types",
          "node",
          "--typeRoots",
          resolve("node_modules/@types"),
          "--outDir",
          join(temp, "out"),
          join(temp, "consumer.ts"),
        ],
        { cwd: temp },
      ).catch((e: { stdout?: string }) => {
        throw new Error(e.stdout);
      });
      const { stdout } = await exec(process.execPath, [join(temp, "out/consumer.js")], {
        cwd: temp,
      });
      expect(stdout).toContain("mock passed");

      const modules = async (entry: string) => {
        const bundle = await rolldown({
          input: join(temp, "out/gen", entry),
          external: [/^effect(\/.*)?$/],
        });
        try {
          const { output } = await bundle.generate({ format: "esm" });
          return output.map((o) => (o.type === "chunk" ? o.code : "")).join("\n");
        } finally {
          await bundle.close();
        }
      };
      expect(await modules("index.js")).not.toMatch(/HttpServerRe|SOAPAction mismatch/);
      expect(await modules("testing.js")).toContain("SOAPAction mismatch");
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }, 60_000);
});
