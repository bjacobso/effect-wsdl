import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Cause, type Context, Effect, Exit, type Layer, Schema } from "effect";
import { expect, it, vi } from "vitest";

const exec = promisify(execFile);

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

import { writeOutput } from "../src/cli/output.js";
import { generate, load, memoryLoader } from "../src/index.js";
import { nodeLoader } from "../src/node.js";
import type { Contract } from "../src/model/index.js";

const fixture = new URL("./fixtures/orders.wsdl", import.meta.url).pathname;
const c = await Effect.runPromise(
  load(fixture).pipe(Effect.provide(nodeLoader([new URL("./fixtures", import.meta.url).pathname]))),
);
const generated = await Effect.runPromise(generate(c));
it("writes, detects drift without writing, and safely regenerates", async () => {
  const temp = await mkdtemp(join(tmpdir(), "wsdl-output-"));
  const out = join(temp, "generated");
  try {
    expect(await writeOutput(out, generated, true)).toBe(false);
    expect(await readdir(temp)).toEqual([]);
    await writeOutput(out, generated);
    expect(await writeOutput(out, generated, true)).toBe(true);
    await writeFile(join(out, "client.ts"), "drift");
    expect(await writeOutput(out, generated, true)).toBe(false);
    expect(await readFile(join(out, "client.ts"), "utf8")).toBe("drift");
    await writeOutput(out, generated);
    expect(await writeOutput(out, generated, true)).toBe(true);
    await writeFile(join(out, "mine.ts"), "mine");
    await expect(writeOutput(out, generated)).rejects.toThrow("unowned");
    expect(await readFile(join(out, "mine.ts"), "utf8")).toBe("mine");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
it("rejects symlinks and forged ownership manifests", async () => {
  const temp = await mkdtemp(join(tmpdir(), "wsdl-output-"));
  const out = join(temp, "generated");
  try {
    await writeOutput(out, generated);
    await symlink(out, join(temp, "link"));
    await expect(writeOutput(join(temp, "link"), generated)).rejects.toThrow("symlink");
    await writeFile(
      join(out, "effect-wsdl.manifest.json"),
      JSON.stringify({ format: 1, owned: ["../outside"] }),
    );
    await expect(writeOutput(out, generated)).rejects.toThrow("manifest");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
it("restores the previous generation when output replacement fails", async () => {
  const temp = await mkdtemp(join(tmpdir(), "wsdl-rollback-"));
  const out = join(temp, "generated");
  const original = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  try {
    await writeOutput(out, generated);
    await writeFile(join(out, "client.ts"), "previous generation");
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (String(from).includes("-stage-")) throw new Error("Injected rename failure");
      return original.rename(from, to);
    });
    await expect(writeOutput(out, generated)).rejects.toThrow("Injected rename failure");
    expect(await readFile(join(out, "client.ts"), "utf8")).toBe("previous generation");
    expect(await readdir(temp)).toEqual(["generated"]);
  } finally {
    vi.mocked(rename).mockImplementation(original.rename);
    await rm(temp, { recursive: true, force: true });
  }
});

it("emits human-readable, collision-safe names and structural Effect 4 schemas", async () => {
  const schemas = generated.files["schemas.ts"]!;
  const client = generated.files["client.ts"]!;
  expect(schemas).not.toContain("schemaFor");
  expect(schemas).not.toContain("Schema.declare");
  expect(schemas).not.toContain("Value1");
  expect(schemas).not.toContain("Operation1");
  expect(schemas).toContain("export const GetOrderInput");
  expect(schemas).toContain("export const GetOrderOutput");
  expect(schemas).toContain("export const GetOrderFault");
  expect(schemas).toContain("export const OrderNotFoundFault");
  expect(schemas).toContain('export const Status = Schema.Literals(["pending", "shipped"])');
  expect(client).toContain("export class OrdersClient extends Context.Service<");
  expect(client).toContain("static readonly layerTest =");

  // Verify collision-safe _2 suffixing across distinct namespaces with the same local type name.
  const collisionWsdl = `<?xml version="1.0" encoding="UTF-8"?>
<wsdl:definitions xmlns:wsdl="http://schemas.xmlsoap.org/wsdl/"
  xmlns:soap="http://schemas.xmlsoap.org/wsdl/soap/"
  xmlns:xs="http://www.w3.org/2001/XMLSchema"
  xmlns:tns="urn:a"
  xmlns:b="urn:b"
  targetNamespace="urn:a">
  <wsdl:types>
    <xs:schema targetNamespace="urn:a" elementFormDefault="qualified">
      <xs:import namespace="urn:b" schemaLocation="b.xsd"/>
      <xs:complexType name="Item">
        <xs:sequence><xs:element name="a" type="xs:string"/></xs:sequence>
      </xs:complexType>
      <xs:element name="Check">
        <xs:complexType>
          <xs:sequence>
            <xs:element name="first" type="tns:Item"/>
            <xs:element name="second" type="b:Item"/>
          </xs:sequence>
        </xs:complexType>
      </xs:element>
      <xs:element name="CheckResponse">
        <xs:complexType>
          <xs:sequence><xs:element name="ok" type="xs:boolean"/></xs:sequence>
        </xs:complexType>
      </xs:element>
    </xs:schema>
  </wsdl:types>
  <wsdl:message name="In"><wsdl:part name="body" element="tns:Check"/></wsdl:message>
  <wsdl:message name="Out"><wsdl:part name="body" element="tns:CheckResponse"/></wsdl:message>
  <wsdl:portType name="PT">
    <wsdl:operation name="Check">
      <wsdl:input message="tns:In"/>
      <wsdl:output message="tns:Out"/>
    </wsdl:operation>
  </wsdl:portType>
  <wsdl:binding name="B" type="tns:PT">
    <soap:binding style="document" transport="http://schemas.xmlsoap.org/soap/http"/>
    <wsdl:operation name="Check">
      <soap:operation soapAction="urn:a/Check"/>
      <wsdl:input><soap:body use="literal"/></wsdl:input>
      <wsdl:output><soap:body use="literal"/></wsdl:output>
    </wsdl:operation>
  </wsdl:binding>
  <wsdl:service name="Svc">
    <wsdl:port name="P" binding="tns:B">
      <soap:address location="http://localhost:8080/soap"/>
    </wsdl:port>
  </wsdl:service>
</wsdl:definitions>`;
  const bXsd = `<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" targetNamespace="urn:b" elementFormDefault="qualified">
  <xs:complexType name="Item">
    <xs:sequence><xs:element name="b" type="xs:int"/></xs:sequence>
  </xs:complexType>
</xs:schema>`;
  const collisionContract = await Effect.runPromise(
    load("file:///a.wsdl").pipe(
      Effect.provide(memoryLoader({ "file:///a.wsdl": collisionWsdl, "file:///b.xsd": bXsd })),
    ),
  );
  const collisionGen = await Effect.runPromise(generate(collisionContract));
  expect(collisionGen.files["schemas.ts"]).toContain("export type Item =");
  expect(collisionGen.files["schemas.ts"]).toContain("export type Item_2 =");
});

it("compiles recursive and wire-validated structural schemas under strict TS and supports layerTest", async () => {
  const richWsdl = `<?xml version="1.0" encoding="UTF-8"?>
<wsdl:definitions xmlns:wsdl="http://schemas.xmlsoap.org/wsdl/"
  xmlns:soap="http://schemas.xmlsoap.org/wsdl/soap/"
  xmlns:xs="http://www.w3.org/2001/XMLSchema"
  xmlns:tns="urn:rich"
  targetNamespace="urn:rich">
  <wsdl:types>
    <xs:schema targetNamespace="urn:rich" elementFormDefault="qualified">
      <xs:simpleType name="AmountEnum">
        <xs:restriction base="xs:decimal">
          <xs:enumeration value="1.00"/>
          <xs:enumeration value="2.50"/>
        </xs:restriction>
      </xs:simpleType>
      <xs:complexType name="Node">
        <xs:sequence>
          <xs:element name="label" type="xs:string"/>
          <xs:element name="next" type="tns:Node" minOccurs="0"/>
        </xs:sequence>
      </xs:complexType>
      <xs:element name="Inspect">
        <xs:complexType>
          <xs:sequence>
            <xs:element name="small" type="xs:byte"/>
            <xs:element name="big" type="xs:long"/>
            <xs:element name="ubig" type="xs:unsignedLong"/>
            <xs:element name="amount" type="tns:AmountEnum"/>
            <xs:element name="day" type="xs:date"/>
            <xs:element name="stamp" type="xs:dateTime"/>
            <xs:element name="clock" type="xs:time"/>
            <xs:element name="blob" type="xs:base64Binary"/>
            <xs:element name="tags" type="xs:string" minOccurs="1" maxOccurs="2" nillable="true"/>
            <xs:element name="tree" type="tns:Node" minOccurs="0"/>
          </xs:sequence>
          <xs:attribute name="ver" type="xs:int" use="required"/>
          <xs:attribute name="note" type="xs:string"/>
        </xs:complexType>
      </xs:element>
      <xs:element name="InspectResponse">
        <xs:complexType>
          <xs:sequence><xs:element name="ok" type="xs:boolean"/></xs:sequence>
        </xs:complexType>
      </xs:element>
    </xs:schema>
  </wsdl:types>
  <wsdl:message name="In"><wsdl:part name="body" element="tns:Inspect"/></wsdl:message>
  <wsdl:message name="Out"><wsdl:part name="body" element="tns:InspectResponse"/></wsdl:message>
  <wsdl:portType name="RichPT">
    <wsdl:operation name="Inspect">
      <wsdl:input message="tns:In"/>
      <wsdl:output message="tns:Out"/>
    </wsdl:operation>
  </wsdl:portType>
  <wsdl:binding name="RichBinding" type="tns:RichPT">
    <soap:binding style="document" transport="http://schemas.xmlsoap.org/soap/http"/>
    <wsdl:operation name="Inspect">
      <soap:operation soapAction="urn:rich/Inspect"/>
      <wsdl:input><soap:body use="literal"/></wsdl:input>
      <wsdl:output><soap:body use="literal"/></wsdl:output>
    </wsdl:operation>
  </wsdl:binding>
  <wsdl:service name="Rich">
    <wsdl:port name="RichSoap" binding="tns:RichBinding">
      <soap:address location="http://localhost:8080/soap/rich"/>
    </wsdl:port>
  </wsdl:service>
</wsdl:definitions>`;

  const richContract = await Effect.runPromise(
    load("file:///rich.wsdl").pipe(Effect.provide(memoryLoader({ "file:///rich.wsdl": richWsdl }))),
  );
  const richGen = await Effect.runPromise(generate(richContract));
  expect(richGen.files["schemas.ts"]).toContain("Schema.suspend(");

  const temp = await mkdtemp(join(tmpdir(), "wsdl-schemas-"));
  try {
    await writeFile(join(temp, "package.json"), JSON.stringify({ type: "module", private: true }));
    await symlink(resolve("node_modules"), join(temp, "node_modules"));
    // Point effect-wsdl/runtime to the local built dist for compilation
    const srcDir = join(temp, "gen");
    await writeOutput(srcDir, richGen);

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
        join(srcDir, "schemas.ts"),
      ],
      { cwd: temp },
    );

    const mod = await import(pathToFileURL(join(temp, "out/schemas.js")).href);
    const InspectInput = mod.InspectInput as Schema.Codec<unknown>;
    const NodeSchema = mod.Node as Schema.Codec<unknown>;

    // Introspectability via Standard JSON Schema V1
    const nodeJson = Schema.toStandardJSONSchemaV1(NodeSchema)["~standard"].jsonSchema.input({
      target: "draft-2020-12",
    }) as Record<string, unknown>;
    expect(nodeJson.$defs).toBeDefined();

    const valid = {
      small: 127,
      big: -9223372036854775808n,
      ubig: 18446744073709551615n,
      amount: "1.0",
      day: "2024-02-29",
      stamp: "2024-02-29T23:59:59.5Z",
      clock: "12:30:00+02:00",
      blob: new Uint8Array([1, 2, 3]),
      tags: ["a", null],
      tree: { label: "root", next: { label: "leaf" } },
      $attributes: { ver: 1 },
    };
    expect(Schema.decodeUnknownSync(InspectInput)(valid)).toEqual(valid);

    // Wire validation rejections
    expect(Schema.is(InspectInput)({ ...valid, small: 128 })).toBe(false);
    expect(Schema.is(InspectInput)({ ...valid, ubig: -1n })).toBe(false);
    expect(Schema.is(InspectInput)({ ...valid, amount: "3.00" })).toBe(false);
    expect(Schema.is(InspectInput)({ ...valid, day: "2023-02-29" })).toBe(false);
    expect(Schema.is(InspectInput)({ ...valid, stamp: "2024-02-29T25:00:00Z" })).toBe(false);
    expect(Schema.is(InspectInput)({ ...valid, clock: "12:00:00+15:00" })).toBe(false);
    expect(Schema.is(InspectInput)({ ...valid, blob: [1, 2, 3] })).toBe(false);
    expect(Schema.is(InspectInput)({ ...valid, tags: [] })).toBe(false);
    expect(Schema.is(InspectInput)({ ...valid, tags: ["a", "b", "c"] })).toBe(false);
    expect(Schema.is(InspectInput)({ ...valid, extra: 1 })).toBe(false);
    expect(Schema.is(InspectInput)({ ...valid, $attributes: { ver: 1, extra: 2 } })).toBe(false);
    expect(Schema.is(InspectInput)({ ...valid, tree: { label: "a", next: { bad: 1 } } })).toBe(
      false,
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

it("provides OrdersClient.layerTest with clear defects for unmocked operations", async () => {
  const temp = await mkdtemp(join(tmpdir(), "wsdl-layertest-"));
  try {
    await writeFile(join(temp, "package.json"), JSON.stringify({ type: "module", private: true }));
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
    type OrdersShape = {
      readonly getOrder: (input: { readonly orderId: string }) => Effect.Effect<OrderOut>;
    };
    type OrdersService = Context.Service<unknown, OrdersShape> & {
      readonly layerTest: (handlers?: Partial<OrdersShape>) => Layer.Layer<unknown, never, never>;
    };
    const mod = await import(pathToFileURL(join(temp, "out/index.js")).href);
    const OrdersClient = mod.OrdersClient as OrdersService;
    const GetOrderOutput = mod.GetOrderOutput as Schema.Codec<unknown>;

    const jsonSchema = Schema.toStandardJSONSchemaV1(GetOrderOutput)["~standard"].jsonSchema.input({
      target: "draft-2020-12",
    }) as { type?: string; properties?: Record<string, unknown> };
    expect(jsonSchema.type).toBe("object");
    expect(Object.keys(jsonSchema.properties ?? {}).sort()).toEqual(["orderId", "status", "total"]);

    const mocked = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* OrdersClient;
        return yield* client.getOrder({ orderId: "test-1" });
      }).pipe(
        Effect.provide(
          OrdersClient.layerTest({
            getOrder: (input) =>
              Effect.succeed({ orderId: input.orderId, status: "shipped", total: "10.00" }),
          }),
        ),
      ) as Effect.Effect<OrderOut>,
    );
    expect(mocked).toEqual({ orderId: "test-1", status: "shipped", total: "10.00" });

    const unmockedExit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const client = yield* OrdersClient;
        return yield* client.getOrder({ orderId: "test-2" });
      }).pipe(Effect.provide(OrdersClient.layerTest({}))) as Effect.Effect<OrderOut>,
    );
    expect(Exit.isFailure(unmockedExit)).toBe(true);
    if (Exit.isFailure(unmockedExit)) {
      const defect = Cause.squash(unmockedExit.cause);
      expect(defect).toBeInstanceOf(Error);
      expect((defect as Error).message).toContain(
        "OrdersClient.getOrder is not mocked in layerTest",
      );
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

it("wires InvokeOptions on generated client methods and validates all 20 XSD primitives + facets", async () => {
  expect(generated.files["client.ts"]).toContain("type InvokeOptions");
  expect(generated.files["client.ts"]).toContain(
    "readonly getOrder: (input: S.GetOrderInput, options?: InvokeOptions)",
  );
  expect(generated.files["client.ts"]).toContain(
    "getOrder: (input: S.GetOrderInput, options?: InvokeOptions) => invoke(",
  );
  expect(generated.files["client.ts"]).toContain("S.GetOrderOutput, S.GetOrderFault, options)");

  const xsdWsdl = `<?xml version="1.0" encoding="UTF-8"?>
<wsdl:definitions xmlns:wsdl="http://schemas.xmlsoap.org/wsdl/"
  xmlns:soap="http://schemas.xmlsoap.org/wsdl/soap/"
  xmlns:xs="http://www.w3.org/2001/XMLSchema"
  xmlns:tns="urn:xsd20"
  targetNamespace="urn:xsd20">
  <wsdl:types>
    <xs:schema targetNamespace="urn:xsd20" elementFormDefault="qualified">
      <xs:simpleType name="SkuCode">
        <xs:restriction base="xs:string">
          <xs:whiteSpace value="collapse"/>
          <xs:minLength value="3"/>
          <xs:maxLength value="8"/>
          <xs:pattern value="[A-Z]{2}-[0-9]+"/>
        </xs:restriction>
      </xs:simpleType>
      <xs:simpleType name="FixedTag">
        <xs:restriction base="xs:token">
          <xs:length value="4"/>
        </xs:restriction>
      </xs:simpleType>
      <xs:simpleType name="Price">
        <xs:restriction base="xs:decimal">
          <xs:totalDigits value="5"/>
          <xs:fractionDigits value="2"/>
          <xs:minInclusive value="0.01"/>
          <xs:maxExclusive value="1000.00"/>
        </xs:restriction>
      </xs:simpleType>
      <xs:simpleType name="BoundedBig">
        <xs:restriction base="xs:integer">
          <xs:minExclusive value="0"/>
          <xs:maxInclusive value="100"/>
        </xs:restriction>
      </xs:simpleType>
      <xs:simpleType name="BoundedHex">
        <xs:restriction base="xs:hexBinary">
          <xs:length value="2"/>
          <xs:pattern value="[0-9A-F]{4}"/>
        </xs:restriction>
      </xs:simpleType>
      <xs:element name="CheckAll">
        <xs:complexType>
          <xs:sequence>
            <xs:element name="norm" type="xs:normalizedString"/>
            <xs:element name="tok" type="xs:token"/>
            <xs:element name="lang" type="xs:language"/>
            <xs:element name="nmtok" type="xs:NMTOKEN"/>
            <xs:element name="nm" type="xs:Name"/>
            <xs:element name="nc" type="xs:NCName"/>
            <xs:element name="id" type="xs:ID"/>
            <xs:element name="idref" type="xs:IDREF"/>
            <xs:element name="uri" type="xs:anyURI"/>
            <xs:element name="nonPos" type="xs:nonPositiveInteger"/>
            <xs:element name="neg" type="xs:negativeInteger"/>
            <xs:element name="nonNeg" type="xs:nonNegativeInteger"/>
            <xs:element name="pos" type="xs:positiveInteger"/>
            <xs:element name="hex" type="xs:hexBinary"/>
            <xs:element name="dur" type="xs:duration"/>
            <xs:element name="gy" type="xs:gYear"/>
            <xs:element name="gym" type="xs:gYearMonth"/>
            <xs:element name="gmd" type="xs:gMonthDay"/>
            <xs:element name="gd" type="xs:gDay"/>
            <xs:element name="gm" type="xs:gMonth"/>
            <xs:element name="sku" type="tns:SkuCode"/>
            <xs:element name="fixedTag" type="tns:FixedTag"/>
            <xs:element name="price" type="tns:Price"/>
            <xs:element name="boundedBig" type="tns:BoundedBig"/>
            <xs:element name="boundedHex" type="tns:BoundedHex"/>
          </xs:sequence>
        </xs:complexType>
      </xs:element>
      <xs:element name="CheckAllResponse">
        <xs:complexType>
          <xs:sequence><xs:element name="ok" type="xs:boolean"/></xs:sequence>
        </xs:complexType>
      </xs:element>
    </xs:schema>
  </wsdl:types>
  <wsdl:message name="In"><wsdl:part name="body" element="tns:CheckAll"/></wsdl:message>
  <wsdl:message name="Out"><wsdl:part name="body" element="tns:CheckAllResponse"/></wsdl:message>
  <wsdl:portType name="PT">
    <wsdl:operation name="CheckAll">
      <wsdl:input message="tns:In"/>
      <wsdl:output message="tns:Out"/>
    </wsdl:operation>
  </wsdl:portType>
  <wsdl:binding name="B" type="tns:PT">
    <soap:binding style="document" transport="http://schemas.xmlsoap.org/soap/http"/>
    <wsdl:operation name="CheckAll">
      <soap:operation soapAction="urn:xsd20/CheckAll"/>
      <wsdl:input><soap:body use="literal"/></wsdl:input>
      <wsdl:output><soap:body use="literal"/></wsdl:output>
    </wsdl:operation>
  </wsdl:binding>
  <wsdl:service name="Xsd20">
    <wsdl:port name="P" binding="tns:B">
      <soap:address location="http://localhost:8080/soap/xsd20"/>
    </wsdl:port>
  </wsdl:service>
</wsdl:definitions>`;

  const xsdContract = await Effect.runPromise(
    load("file:///xsd20.wsdl").pipe(
      Effect.provide(memoryLoader({ "file:///xsd20.wsdl": xsdWsdl })),
    ),
  );
  const xsdGen = await Effect.runPromise(generate(xsdContract));

  const temp = await mkdtemp(join(tmpdir(), "wsdl-xsd20-"));
  try {
    await writeFile(join(temp, "package.json"), JSON.stringify({ type: "module", private: true }));
    await mkdir(join(temp, "node_modules"));
    await symlink(resolve("node_modules/effect"), join(temp, "node_modules/effect"));
    await symlink(resolve("."), join(temp, "node_modules/effect-wsdl"));
    const srcDir = join(temp, "gen");
    await writeOutput(srcDir, xsdGen);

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

    const mod = await import(pathToFileURL(join(temp, "out/schemas.js")).href);
    const CheckAllInput = mod.CheckAllInput as Schema.Codec<unknown>;

    const valid = {
      norm: "hello  world",
      tok: "hello world",
      lang: "en-US",
      nmtok: "item.1:a",
      nm: "ns:item",
      nc: "item_1",
      id: "id_1",
      idref: "ref_1",
      uri: "https://example.com/a%20b#frag",
      nonPos: 0n,
      neg: -1n,
      nonNeg: 0n,
      pos: 1n,
      hex: new Uint8Array([0xde, 0xad]),
      dur: "P1Y2M3DT4H5M6.5S",
      gy: "2024Z",
      gym: "2024-02",
      gmd: "--02-29",
      gd: "---31",
      gm: "--12--",
      sku: "AB-123",
      fixedTag: "😀abc",
      price: "123.45",
      boundedBig: 42n,
      boundedHex: new Uint8Array([0x0a, 0xff]),
    };

    expect(Schema.decodeUnknownSync(CheckAllInput)(valid)).toEqual(valid);

    // Primitive rejections
    expect(Schema.is(CheckAllInput)({ ...valid, norm: "bad\ttab" })).toBe(false);
    expect(Schema.is(CheckAllInput)({ ...valid, tok: "  leading" })).toBe(false);
    expect(Schema.is(CheckAllInput)({ ...valid, lang: "123" })).toBe(false);
    expect(Schema.is(CheckAllInput)({ ...valid, nmtok: "has space" })).toBe(false);
    expect(Schema.is(CheckAllInput)({ ...valid, nm: "1bad" })).toBe(false);
    expect(Schema.is(CheckAllInput)({ ...valid, nc: "a:b" })).toBe(false);
    expect(Schema.is(CheckAllInput)({ ...valid, id: "a:b" })).toBe(false);
    expect(Schema.is(CheckAllInput)({ ...valid, idref: "1bad" })).toBe(false);
    expect(Schema.is(CheckAllInput)({ ...valid, uri: "https://example.com/%ZZ" })).toBe(false);
    expect(Schema.is(CheckAllInput)({ ...valid, nonPos: 1n })).toBe(false);
    expect(Schema.is(CheckAllInput)({ ...valid, neg: 0n })).toBe(false);
    expect(Schema.is(CheckAllInput)({ ...valid, nonNeg: -1n })).toBe(false);
    expect(Schema.is(CheckAllInput)({ ...valid, pos: 0n })).toBe(false);
    expect(Schema.is(CheckAllInput)({ ...valid, hex: "DEAD" })).toBe(false);
    expect(Schema.is(CheckAllInput)({ ...valid, dur: "P" })).toBe(false);
    expect(Schema.is(CheckAllInput)({ ...valid, gy: "0000" })).toBe(false);
    expect(Schema.is(CheckAllInput)({ ...valid, gym: "2024-13" })).toBe(false);
    expect(Schema.is(CheckAllInput)({ ...valid, gmd: "--02-30" })).toBe(false);
    expect(Schema.is(CheckAllInput)({ ...valid, gd: "---32" })).toBe(false);
    expect(Schema.is(CheckAllInput)({ ...valid, gm: "--13" })).toBe(false);

    // Facet rejections
    expect(Schema.is(CheckAllInput)({ ...valid, sku: "ab-123" })).toBe(false);
    expect(Schema.is(CheckAllInput)({ ...valid, sku: "AB-123456" })).toBe(false);
    expect(Schema.is(CheckAllInput)({ ...valid, sku: " AB-12" })).toBe(false);
    expect(Schema.is(CheckAllInput)({ ...valid, fixedTag: "abc" })).toBe(false);
    expect(Schema.is(CheckAllInput)({ ...valid, price: "0.00" })).toBe(false);
    expect(Schema.is(CheckAllInput)({ ...valid, price: "1000.00" })).toBe(false);
    expect(Schema.is(CheckAllInput)({ ...valid, price: "123.456" })).toBe(false);
    expect(Schema.is(CheckAllInput)({ ...valid, price: "1234.56" })).toBe(false);
    expect(Schema.is(CheckAllInput)({ ...valid, boundedBig: 0n })).toBe(false);
    expect(Schema.is(CheckAllInput)({ ...valid, boundedBig: 101n })).toBe(false);
    expect(Schema.is(CheckAllInput)({ ...valid, boundedHex: new Uint8Array([0x0a]) })).toBe(false);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

it("generates simpleContent, choice, all, JSDoc documentation, and one-way operations cleanly under strict TS", async () => {
  const xsd = "http://www.w3.org/2001/XMLSchema";
  const ns = "urn:wave2";
  const contract: Contract = {
    sources: [{ id: "file:///wave2.wsdl", hash: "abc" }],
    types: {
      [`{${xsd}}string`]: { kind: "primitive", primitive: "string" },
      [`{${xsd}}decimal`]: { kind: "primitive", primitive: "decimal" },
      [`{${xsd}}boolean`]: { kind: "primitive", primitive: "boolean" },
      [`{${xsd}}integer`]: { kind: "primitive", primitive: "integer" },
      [`{${ns}}Money`]: {
        kind: "simpleContent",
        base: `{${xsd}}decimal`,
        documentation: "Monetary amount with ISO currency (note: avoid */ breakout).",
        attributes: [
          {
            namespace: "",
            local: "currency",
            type: `{${xsd}}string`,
            required: true,
            documentation: "ISO-4217 currency code",
          },
          {
            namespace: "",
            local: "note",
            type: `{${xsd}}string`,
            required: false,
          },
        ],
      },
      [`{${ns}}PaymentMethod`]: {
        kind: "complex",
        compositor: "choice",
        documentation: "Choose exactly one payment instrument.\nSecond line of docs.",
        elements: [
          {
            namespace: ns,
            local: "card",
            type: `{${xsd}}string`,
            min: 1,
            max: 1,
            nillable: false,
            documentation: "Card PAN token",
          },
          {
            namespace: ns,
            local: "bank",
            type: `{${xsd}}string`,
            min: 1,
            max: 1,
            nillable: false,
          },
        ],
        attributes: [
          {
            namespace: "",
            local: "preferred",
            type: `{${xsd}}boolean`,
            required: false,
          },
        ],
      },
      [`{${ns}}OptionalChoice`]: {
        kind: "complex",
        compositor: "choice",
        elements: [
          {
            namespace: ns,
            local: "code",
            type: `{${xsd}}string`,
            min: 0,
            max: 1,
            nillable: false,
          },
          {
            namespace: ns,
            local: "count",
            type: `{${xsd}}integer`,
            min: 0,
            max: 1,
            nillable: false,
          },
        ],
        attributes: [],
      },
      [`{${ns}}Address`]: {
        kind: "complex",
        compositor: "all",
        documentation: "Unordered postal address fields",
        elements: [
          {
            namespace: ns,
            local: "street",
            type: `{${xsd}}string`,
            min: 1,
            max: 1,
            nillable: false,
            documentation: "Street line 1",
          },
          {
            namespace: ns,
            local: "zip",
            type: `{${xsd}}string`,
            min: 0,
            max: 1,
            nillable: false,
          },
        ],
        attributes: [],
      },
      [`{${ns}}SubmitPayment#type`]: {
        kind: "complex",
        elements: [
          {
            namespace: ns,
            local: "amount",
            type: `{${ns}}Money`,
            min: 1,
            max: 1,
            nillable: false,
          },
          {
            namespace: ns,
            local: "method",
            type: `{${ns}}PaymentMethod`,
            min: 1,
            max: 1,
            nillable: false,
          },
          {
            namespace: ns,
            local: "extra",
            type: `{${ns}}OptionalChoice`,
            min: 1,
            max: 1,
            nillable: false,
          },
          {
            namespace: ns,
            local: "address",
            type: `{${ns}}Address`,
            min: 1,
            max: 1,
            nillable: false,
          },
        ],
        attributes: [],
      },
      [`{${ns}}SubmitPaymentResponse#type`]: {
        kind: "complex",
        elements: [
          {
            namespace: ns,
            local: "ok",
            type: `{${xsd}}boolean`,
            min: 1,
            max: 1,
            nillable: false,
          },
        ],
        attributes: [],
      },
      [`{${ns}}Notify#type`]: {
        kind: "complex",
        elements: [
          {
            namespace: ns,
            local: "event",
            type: `{${xsd}}string`,
            min: 1,
            max: 1,
            nillable: false,
          },
        ],
        attributes: [],
      },
    },
    ports: [
      {
        service: `{${ns}}Payments`,
        name: "PaymentsPort",
        endpoint: "http://localhost:8080/payments",
        documentation: "Payments SOAP service port",
        diagnostics: [],
        operations: [
          {
            name: "SubmitPayment",
            action: "urn:wave2/SubmitPayment",
            documentation: "Submit a payment with */ safely escaped.",
            input: {
              namespace: ns,
              local: "SubmitPayment",
              type: `{${ns}}SubmitPayment#type`,
              min: 1,
              max: 1,
              nillable: false,
            },
            output: {
              namespace: ns,
              local: "SubmitPaymentResponse",
              type: `{${ns}}SubmitPaymentResponse#type`,
              min: 1,
              max: 1,
              nillable: false,
            },
            faults: [],
          },
          {
            name: "Notify",
            action: "urn:wave2/Notify",
            oneWay: true,
            documentation: "Fire-and-forget audit notification.",
            input: {
              namespace: ns,
              local: "Notify",
              type: `{${ns}}Notify#type`,
              min: 1,
              max: 1,
              nillable: false,
            },
            faults: [],
          },
        ],
      },
    ],
  };

  const gen = await Effect.runPromise(generate(contract));
  const schemas = gen.files["schemas.ts"]!;
  const client = gen.files["client.ts"]!;

  // Verify JSDoc with safe */ escaping, Schema.Void, and Effect<void, ...>
  expect(schemas).toContain(
    "/** Monetary amount with ISO currency (note: avoid *\\/ breakout). */",
  );
  expect(schemas).toContain("/** ISO-4217 currency code */");
  expect(schemas).toContain("export type NotifyOutput = void;");
  expect(schemas).toContain("export const NotifyOutput = Schema.Void;");
  expect(client).toContain("/** Payments SOAP service port */");
  expect(client).toContain("/** Submit a payment with *\\/ safely escaped. */");
  expect(client).toContain("/** Fire-and-forget audit notification. */");
  expect(client).toContain(
    "readonly notify: (input: S.NotifyInput, options?: InvokeOptions) => Effect.Effect<void, OperationError<S.NotifyFault>>;",
  );

  const temp = await mkdtemp(join(tmpdir(), "wsdl-wave2-"));
  try {
    await writeFile(join(temp, "package.json"), JSON.stringify({ type: "module", private: true }));
    await mkdir(join(temp, "node_modules"));
    await symlink(resolve("node_modules/effect"), join(temp, "node_modules/effect"));
    await symlink(resolve("."), join(temp, "node_modules/effect-wsdl"));
    const srcDir = join(temp, "gen");
    await writeOutput(srcDir, gen);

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

    const mod = await import(pathToFileURL(join(temp, "out/schemas.js")).href);
    const Money = mod.Money as Schema.Codec<unknown>;
    const PaymentMethod = mod.PaymentMethod as Schema.Codec<unknown>;
    const OptionalChoice = mod.OptionalChoice as Schema.Codec<unknown>;
    const Address = mod.Address as Schema.Codec<unknown>;
    const NotifyOutput = mod.NotifyOutput as Schema.Codec<unknown>;

    // simpleContent
    const validMoney = { $value: "19.95", $attributes: { currency: "USD" } };
    expect(Schema.decodeUnknownSync(Money)(validMoney)).toEqual(validMoney);
    expect(Schema.is(Money)({ $value: "19.95" })).toBe(false);
    expect(Schema.is(Money)({ $attributes: { currency: "USD" } })).toBe(false);
    expect(Schema.is(Money)({ ...validMoney, extra: true })).toBe(false);
    expect(Schema.is(Money)({ $value: "19.95", $attributes: { currency: "USD", bad: 1 } })).toBe(
      false,
    );

    // choice (required)
    expect(Schema.is(PaymentMethod)({ card: "tok_1" })).toBe(true);
    expect(Schema.is(PaymentMethod)({ bank: "IBAN", $attributes: { preferred: true } })).toBe(true);
    expect(Schema.is(PaymentMethod)({})).toBe(false);
    expect(Schema.is(PaymentMethod)({ card: "tok_1", bank: "IBAN" })).toBe(false);
    expect(Schema.is(PaymentMethod)({ card: "tok_1", extra: 1 })).toBe(false);

    // choice (optional)
    expect(Schema.is(OptionalChoice)({})).toBe(true);
    expect(Schema.is(OptionalChoice)({ code: "X" })).toBe(true);
    expect(Schema.is(OptionalChoice)({ count: 42n })).toBe(true);
    expect(Schema.is(OptionalChoice)({ code: "X", count: 42n })).toBe(false);

    // all
    expect(Schema.is(Address)({ street: "123 Main" })).toBe(true);
    expect(Schema.is(Address)({ street: "123 Main", zip: "94107" })).toBe(true);
    expect(Schema.is(Address)({ zip: "94107" })).toBe(false);
    expect(Schema.is(Address)({ street: "123 Main", extra: 1 })).toBe(false);

    // one-way output schema
    expect(Schema.decodeUnknownSync(NotifyOutput)(undefined)).toBeUndefined();

    // Description annotations reflected into Standard JSON Schema V1
    const moneyJson = JSON.stringify(
      Schema.toStandardJSONSchemaV1(Money)["~standard"].jsonSchema.input({
        target: "draft-2020-12",
      }),
    );
    expect(moneyJson).toContain("Monetary amount with ISO currency");
    expect(moneyJson).toContain("ISO-4217 currency code");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
