import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Result } from "effect";
import { describe, expect, it } from "vitest";
import { generate, inspect, load, memoryLoader, nodeLoader } from "../src/index.js";
import { decodeElement, encodeElement } from "../src/runtime/codec.js";
import { parseXml } from "../src/xml.js";

const wsdl = await readFile(new URL("./fixtures/orders.wsdl", import.meta.url), "utf8");
const url = "file:///contracts/orders.wsdl";
const contract = (text = wsdl, extras: Record<string, string> = {}) =>
  Effect.runPromise(load(url).pipe(Effect.provide(memoryLoader({ [url]: text, ...extras }))));

describe("XML and contracts", () => {
  it("maps element references, arrays, nil and local attributes from actual XSD", async () => {
    const enriched = wsdl
      .replace(
        '<xs:element name="orderId" type="xs:string"/>',
        '<xs:element ref="tns:Token" minOccurs="0" maxOccurs="3"/>',
      )
      .replace(
        "</xs:sequence></xs:complexType>",
        '</xs:sequence><xs:attribute name="version" type="xs:int" use="required"/></xs:complexType>',
      )
      .replace(
        '<xs:simpleType name="Status">',
        '<xs:element name="Token" type="xs:string" nillable="true"/><xs:simpleType name="Status">',
      );
    const c = await contract(enriched);
    expect(c.ports[0]?.diagnostics).toEqual([]);
    const element = c.ports[0]!.operations[0]!.input;
    const input = { Token: [null, "", "a"], $attributes: { version: 2 } };
    expect(
      decodeElement(
        element,
        parseXml(
          '<GetOrder xmlns="urn:orders" xmlns:i="http://www.w3.org/2001/XMLSchema-instance" version="2"><Token i:nil="true"/><Token/><Token>a</Token></GetOrder>',
        ),
        c.types,
      ),
    ).toEqual(input);
    expect(() =>
      encodeElement(element, { ...input, Token: ["a", "b", "c", "d"] }, c.types),
    ).toThrow("occurrence");
    const output = await Effect.runPromise(generate(c));
    expect(output.files["schemas.ts"]).toContain("ReadonlyArray<");
    expect(output.files["schemas.ts"]).toContain("$attributes:");
  });
  it("loads cyclic WSDL imports and catalog-located schemas", async () => {
    const imported = wsdl.replace(
      "<wsdl:types>",
      '<wsdl:import namespace="urn:other" location="other.wsdl"/><wsdl:types>',
    );
    const other =
      '<w:definitions xmlns:w="http://schemas.xmlsoap.org/wsdl/" targetNamespace="urn:other"><w:import namespace="urn:orders" location="orders.wsdl"/></w:definitions>';
    const c = await contract(imported, { "file:///contracts/other.wsdl": other });
    expect(c.sources).toHaveLength(2);
    expect(c.ports[0]?.diagnostics).toEqual([]);
    const catalogWsdl = wsdl.replace(
      '<xs:simpleType name="Status">',
      '<xs:import namespace="urn:extra"/><xs:simpleType name="Status">',
    );
    const result = await Effect.runPromise(
      load(url, { catalog: { "urn:extra": "extra.xsd" } }).pipe(
        Effect.provide(
          memoryLoader({
            [url]: catalogWsdl,
            "file:///contracts/extra.xsd":
              '<x:schema xmlns:x="http://www.w3.org/2001/XMLSchema" targetNamespace="urn:extra"/>',
          }),
        ),
      ),
    );
    expect(result.sources).toHaveLength(2);
  });
  it("escapes generated strings and rejects malformed XML local names", async () => {
    const c = await contract(
      wsdl.replace(
        'soapAction="urn:orders/GetOrder"',
        'soapAction="urn:orders/&quot;injection&quot;"',
      ),
    );
    const output = await Effect.runPromise(generate(c));
    expect(output.files["metadata.ts"]).toContain('urn:orders/\\"injection\\"');
    const invalid = await contract(wsdl.replace('name="orderId"', 'name="bad&lt;name"'));
    expect(invalid.ports[0]?.diagnostics[0]?.message).toBe("Invalid XML local name");
  });
  it("loads and inspects the complete Orders contract", async () => {
    const c = await contract();
    expect(c.ports[0]?.diagnostics).toEqual([]);
    expect(inspect(c).services[0]?.ports[0]?.operations).toEqual(["GetOrder"]);
    const a = await Effect.runPromise(generate(c));
    expect(a).toEqual(await Effect.runPromise(generate(c)));
    expect(a.files["client.ts"]).toContain("OrdersClient");
    expect(a.files["effect-wsdl.manifest.json"]).not.toContain("file:");
  });
  it.each([
    ['style="document"', 'style="rpc"', "document style"],
    ['use="literal"', 'use="encoded"', "literal"],
    ["<xs:sequence>", "<xs:choice>", "Malformed"],
    ['type="xs:string"', 'type="xs:QName"', "datatype"],
    [
      '<xs:restriction base="xs:string"><xs:enumeration value="pending"/><xs:enumeration value="shipped"/></xs:restriction>',
      '<xs:list itemType="xs:string"/>',
      "list",
    ],
    [
      '<soap:body use="literal"/>',
      '<soap:header message="tns:GetOrderInput" part="body" use="literal"/><soap:body use="literal"/>',
      "header",
    ],
    ["<xs:complexType>", '<xs:complexType mixed="true">', "Mixed"],
  ])("rejects unsupported %s → %s", async (from, to, message) => {
    const changed = wsdl.replace(from, to);
    if (message === "Malformed") {
      await expect(contract(changed)).rejects.toThrow("Malformed");
      return;
    }
    const c = await contract(changed);
    expect(c.ports[0]?.diagnostics[0]?.message).toContain(message);
    await expect(Effect.runPromise(generate(c))).rejects.toThrow(message);
  });
  it("resolves imported schemas, includes, chameleon namespaces and cycles", async () => {
    const begin = wsdl.indexOf("    <xs:schema");
    const end = wsdl.indexOf("</xs:schema>") + "</xs:schema>".length;
    const inline = wsdl.slice(begin, end);
    const main =
      wsdl.slice(0, begin) +
      '<xs:schema><xs:import namespace="urn:orders" schemaLocation="types.xsd"/></xs:schema>' +
      wsdl.slice(end);
    const external = inline
      .replace(
        "<xs:schema ",
        '<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:tns="urn:orders" ',
      )
      .replace("</xs:schema>", '<xs:include schemaLocation="extra.xsd"/></xs:schema>');
    const extra =
      '<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"><xs:include schemaLocation="types.xsd"/><xs:simpleType name="Extra"><xs:restriction base="xs:string"><xs:enumeration value="ok"/></xs:restriction></xs:simpleType></xs:schema>';
    const c = await contract(main, {
      "file:///contracts/types.xsd": external,
      "file:///contracts/extra.xsd": extra,
    });
    expect(c.sources).toHaveLength(3);
    expect(c.ports[0]?.diagnostics).toEqual([]);
    await expect(
      contract(main, {
        "file:///contracts/types.xsd": external.replace(
          'targetNamespace="urn:orders"',
          'targetNamespace="urn:wrong"',
        ),
      }),
    ).rejects.toThrow("namespace");
  });
  it("resolves recursive complex types without recursive loading", async () => {
    const recursive = wsdl
      .replace('type="xs:string"', 'type="tns:Node"')
      .replace(
        '<xs:simpleType name="Status">',
        '<xs:complexType name="Node"><xs:sequence><xs:element name="next" type="tns:Node" minOccurs="0"/></xs:sequence></xs:complexType><xs:simpleType name="Status">',
      );
    const c = await contract(recursive);
    expect(c.ports[0]?.diagnostics).toEqual([]);
    await expect(Effect.runPromise(generate(c))).resolves.toBeDefined();
  });
  it("requires selection when multiple supported ports exist", async () => {
    const c = await contract(
      wsdl.replace(
        "</wsdl:service>",
        '<wsdl:port name="Other" binding="tns:OrdersSoapBinding"><soap:address location="https://example.com/soap"/></wsdl:port></wsdl:service>',
      ),
    );
    await expect(Effect.runPromise(generate(c))).rejects.toThrow("Ambiguous");
    await expect(Effect.runPromise(generate(c, { port: "Other" }))).resolves.toBeDefined();
  });
  it("reports unbound prefixes and unresolved references", async () => {
    await expect(
      contract(wsdl.replace('type="xs:string"', 'type="missing:string"')),
    ).rejects.toThrow("Unbound");
    const c = await contract(wsdl.replace('type="xs:string"', 'type="tns:Missing"'));
    expect(c.ports[0]?.diagnostics[0]?.code).toBe("ResolutionError");
  });
  it("rejects missing part names and missing soapAction attributes", async () => {
    const noPartName = await contract(
      wsdl.replace('name="body" element="tns:GetOrder"', 'element="tns:GetOrder"'),
    );
    expect(noPartName.ports[0]?.diagnostics[0]?.code).toBe("ResolutionError");
    const noSoapAction = await contract(wsdl.replace(' soapAction="urn:orders/GetOrder"', ""));
    expect(noSoapAction.ports[0]?.diagnostics[0]?.code).toBe("ResolutionError");
  });
  it("resolves XSD restriction facets and ignores xsi:noNamespaceSchemaLocation", async () => {
    const faceted = wsdl.replace(
      '<xs:element name="orderId" type="xs:string"/>',
      '<xs:element name="orderId"><xs:simpleType><xs:restriction base="xs:token"><xs:minLength value="2"/><xs:maxLength value="8"/><xs:pattern value="[A-Z0-9]+"/></xs:restriction></xs:simpleType></xs:element>',
    );
    const c = await contract(faceted);
    expect(c.ports[0]?.diagnostics).toEqual([]);
    const inputEl = c.ports[0]!.operations[0]!.input;
    expect(
      decodeElement(
        inputEl,
        parseXml(
          '<GetOrder xmlns="urn:orders" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="orders.xsd"><orderId>  ORD1  </orderId></GetOrder>',
        ),
        c.types,
      ),
    ).toEqual({ orderId: "ORD1" });
    expect(() => encodeElement(inputEl, { orderId: "a" }, c.types)).toThrow("minLength");
    expect(() => encodeElement(inputEl, { orderId: "bad-id" }, c.types)).toThrow("pattern");
  });
  it("blocks entity declarations and malformed XML and enforces depth", () => {
    for (const xml of [
      '<!DOCTYPE a [<!ENTITY x "expanded">]><a>&x;</a>',
      "<a><b></a>",
      '<a x="1" x="2"/>',
      "<a>&unknown;</a>",
    ])
      expect(() => parseXml(xml)).toThrow();
    expect(() => parseXml("<a><b><c/></b></a>", "test", 2)).toThrow("depth");
    const n = parseXml('<a xmlns="urn:a" xmlns:x="urn:b"><x:b/><c/></a>');
    expect(n.children.map((c) => c.namespace)).toEqual(["urn:b", "urn:a"]);
    expect(n.location.line).toBe(1);
  });
  it("enforces byte budgets and local root policies", async () => {
    const limited = await Effect.runPromise(
      load(url, { maxDocumentBytes: 10 }).pipe(
        Effect.provide(memoryLoader({ [url]: wsdl })),
        Effect.result,
      ),
    );
    expect(Result.isFailure(limited) && limited.failure._tag).toBe("ResourceError");
    const temp = await mkdtemp(join(tmpdir(), "wsdl-roots-"));
    try {
      await writeFile(join(temp, "outside.wsdl"), wsdl);
      const inside = await mkdtemp(join(temp, "inside-"));
      await symlink(join(temp, "outside.wsdl"), join(inside, "escape.wsdl"));
      await expect(
        Effect.runPromise(
          load(join(inside, "escape.wsdl")).pipe(Effect.provide(nodeLoader([inside]))),
        ),
      ).rejects.toThrow("outside");
      await expect(
        Effect.runPromise(
          load("https://example.com/a.wsdl").pipe(Effect.provide(nodeLoader([inside]))),
        ),
      ).rejects.toThrow("Remote loading");
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  it("resolves complexContent extension chains, attribute overrides, and detects cycles", async () => {
    const extWsdl = wsdl
      .replace(
        '<xs:element name="orderId" type="xs:string"/>',
        '<xs:element name="item" type="tns:GrandChild"/>',
      )
      .replace(
        '<xs:simpleType name="Status">',
        `<xs:complexType name="Base">
          <xs:sequence><xs:element name="id" type="xs:int"/></xs:sequence>
          <xs:attribute name="version" type="xs:string" default="1"/>
          <xs:attribute name="tag" type="xs:string"/>
        </xs:complexType>
        <xs:complexType name="Child">
          <xs:complexContent>
            <xs:extension base="tns:Base">
              <xs:sequence><xs:element name="name" type="xs:string"/></xs:sequence>
              <xs:attribute name="version" type="xs:string" use="required"/>
            </xs:extension>
          </xs:complexContent>
        </xs:complexType>
        <xs:complexType name="GrandChild">
          <xs:complexContent>
            <xs:extension base="tns:Child">
              <xs:sequence><xs:element name="extra" type="xs:boolean"/></xs:sequence>
            </xs:extension>
          </xs:complexContent>
        </xs:complexType>
        <xs:simpleType name="Status">`,
      );
    const c = await contract(extWsdl);
    expect(c.ports[0]?.diagnostics).toEqual([]);
    const gcType = c.types["{urn:orders}GrandChild"];
    expect(gcType?.kind).toBe("complex");
    if (gcType?.kind === "complex") {
      expect(gcType.elements.map((e) => e.local)).toEqual(["id", "name", "extra"]);
      expect(gcType.attributes.map((a) => [a.local, a.required])).toEqual([
        ["version", true],
        ["tag", false],
      ]);
    }
    const inputEl = c.ports[0]!.operations[0]!.input;
    const payload = {
      item: { id: 1, name: "widget", extra: true, $attributes: { version: "2", tag: "a" } },
    };
    expect(
      decodeElement(inputEl, parseXml(encodeElement(inputEl, payload, c.types)), c.types),
    ).toEqual(payload);

    // Cycle detection in base type chain
    const cyclicWsdl = wsdl
      .replace(
        '<xs:element name="orderId" type="xs:string"/>',
        '<xs:element name="item" type="tns:A"/>',
      )
      .replace(
        '<xs:simpleType name="Status">',
        `<xs:complexType name="A">
          <xs:complexContent><xs:extension base="tns:B"/></xs:complexContent>
        </xs:complexType>
        <xs:complexType name="B">
          <xs:complexContent><xs:extension base="tns:A"/></xs:complexContent>
        </xs:complexType>
        <xs:simpleType name="Status">`,
      );
    const cyc = await contract(cyclicWsdl);
    expect(cyc.ports[0]?.diagnostics[0]?.code).toBe("ResolutionError");
    expect(cyc.ports[0]?.diagnostics[0]?.message).toContain("Circular");
  });

  it("resolves complexContent restriction and rejects invalid widening", async () => {
    const resWsdl = wsdl
      .replace(
        '<xs:element name="orderId" type="xs:string"/>',
        '<xs:element name="item" type="tns:StrictBox"/>',
      )
      .replace(
        '<xs:simpleType name="Status">',
        `<xs:complexType name="FlexBox">
          <xs:sequence>
            <xs:element name="a" type="xs:string" minOccurs="0" maxOccurs="5"/>
            <xs:element name="b" type="xs:int" minOccurs="0"/>
          </xs:sequence>
          <xs:attribute name="opt" type="xs:string"/>
          <xs:attribute name="keep" type="xs:string"/>
        </xs:complexType>
        <xs:complexType name="StrictBox">
          <xs:complexContent>
            <xs:restriction base="tns:FlexBox">
              <xs:sequence>
                <xs:element name="a" type="xs:string" minOccurs="1" maxOccurs="2"/>
              </xs:sequence>
              <xs:attribute name="opt" type="xs:string" use="prohibited"/>
              <xs:attribute name="keep" type="xs:string" use="required"/>
            </xs:restriction>
          </xs:complexContent>
        </xs:complexType>
        <xs:simpleType name="Status">`,
      );
    const c = await contract(resWsdl);
    expect(c.ports[0]?.diagnostics).toEqual([]);
    const t = c.types["{urn:orders}StrictBox"];
    expect(t?.kind).toBe("complex");
    if (t?.kind === "complex") {
      expect(t.elements.map((e) => [e.local, e.min, e.max])).toEqual([["a", 1, 2]]);
      expect(t.attributes.map((a) => [a.local, a.required])).toEqual([["keep", true]]);
    }

    // Widening maxOccurs in restriction must fail
    const badRes = resWsdl.replace('maxOccurs="2"', 'maxOccurs="10"');
    const bad = await contract(badRes);
    expect(bad.ports[0]?.diagnostics[0]?.code).toBe("ResolutionError");
    expect(bad.ports[0]?.diagnostics[0]?.message).toContain("widens");
  });

  it("resolves simpleContent extension and restriction with facets and codec round-trip", async () => {
    const scWsdl = wsdl
      .replace(
        '<xs:element name="orderId" type="xs:string"/>',
        '<xs:element name="amount" type="tns:RestrictedMoney"/>',
      )
      .replace(
        '<xs:simpleType name="Status">',
        `<xs:complexType name="Money">
          <xs:annotation><xs:documentation>Monetary amount</xs:documentation></xs:annotation>
          <xs:simpleContent>
            <xs:extension base="xs:decimal">
              <xs:attribute name="currency" type="xs:string" use="required"/>
            </xs:extension>
          </xs:simpleContent>
        </xs:complexType>
        <xs:complexType name="RestrictedMoney">
          <xs:simpleContent>
            <xs:restriction base="tns:Money">
              <xs:minInclusive value="0"/>
              <xs:fractionDigits value="2"/>
            </xs:restriction>
          </xs:simpleContent>
        </xs:complexType>
        <xs:simpleType name="Status">`,
      );
    const c = await contract(scWsdl);
    expect(c.ports[0]?.diagnostics).toEqual([]);
    const money = c.types["{urn:orders}Money"];
    expect(money).toMatchObject({
      kind: "simpleContent",
      base: "{http://www.w3.org/2001/XMLSchema}decimal",
      documentation: "Monetary amount",
    });
    const inputEl = c.ports[0]!.operations[0]!.input;
    const valid = { amount: { $value: "12.50", $attributes: { currency: "USD" } } };
    expect(
      decodeElement(inputEl, parseXml(encodeElement(inputEl, valid, c.types)), c.types),
    ).toEqual(valid);
    expect(() =>
      encodeElement(
        inputEl,
        { amount: { $value: "-1.00", $attributes: { currency: "USD" } } },
        c.types,
      ),
    ).toThrow("minInclusive");
  });

  it("resolves choice, all, nested sequences, attribute ref, default/fixed, and documentation", async () => {
    const richWsdl = wsdl
      .replace(
        '<xs:element name="orderId" type="xs:string"/>',
        `<xs:sequence>
          <xs:element name="choiceField" type="tns:ChoiceType">
            <xs:annotation><xs:documentation>Pick one</xs:documentation></xs:annotation>
          </xs:element>
          <xs:element name="allField" type="tns:AllType"/>
          <xs:element name="tag" type="xs:string" minOccurs="0" default="defaultTag"/>
          <xs:element name="ver" type="xs:int" fixed="2"/>
        </xs:sequence>`,
      )
      .replace(
        "</xs:sequence></xs:complexType>",
        '</xs:sequence><xs:attribute ref="ext:locale" default="en-US"/></xs:complexType>',
      )
      .replace(
        '<xs:schema targetNamespace="urn:orders" elementFormDefault="qualified">',
        '<xs:schema targetNamespace="urn:orders" xmlns:ext="urn:ext" elementFormDefault="qualified"><xs:import namespace="urn:ext" schemaLocation="ext.xsd"/>',
      )
      .replace(
        '<xs:simpleType name="Status">',
        `<xs:complexType name="ChoiceType">
          <xs:choice minOccurs="0">
            <xs:element name="byId" type="xs:string"/>
            <xs:element name="byCode" type="xs:int"/>
          </xs:choice>
        </xs:complexType>
        <xs:complexType name="AllType">
          <xs:all>
            <xs:element name="first" type="xs:string"/>
            <xs:element name="second" type="xs:int" minOccurs="0"/>
          </xs:all>
        </xs:complexType>
        <xs:simpleType name="Status">`,
      );
    const extXsd = `<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" targetNamespace="urn:ext">
      <xs:attribute name="locale" type="xs:string">
        <xs:annotation><xs:documentation>BCP 47 locale</xs:documentation></xs:annotation>
      </xs:attribute>
    </xs:schema>`;
    const c = await contract(richWsdl, { "file:///contracts/ext.xsd": extXsd });
    expect(c.ports[0]?.diagnostics).toEqual([]);

    const inputEl = c.ports[0]!.operations[0]!.input;
    const inputType = c.types[inputEl.type];
    expect(inputType?.kind).toBe("complex");
    if (inputType?.kind === "complex") {
      // Nested sequence flattened
      expect(inputType.elements.map((e) => e.local)).toEqual([
        "choiceField",
        "allField",
        "tag",
        "ver",
      ]);
      expect(inputType.elements[0]?.documentation).toBe("Pick one");
      expect(inputType.elements[2]?.default).toBe("defaultTag");
      expect(inputType.elements[3]?.fixed).toBe("2");
      expect(inputType.attributes[0]).toMatchObject({
        namespace: "urn:ext",
        local: "locale",
        default: "en-US",
        documentation: "BCP 47 locale",
      });
    }

    expect(c.types["{urn:orders}ChoiceType"]).toMatchObject({
      kind: "complex",
      compositor: "choice",
    });
    expect(c.types["{urn:orders}AllType"]).toMatchObject({
      kind: "complex",
      compositor: "all",
    });

    // Decode with out-of-order xs:all, empty optional choice, missing defaulted element & attribute ref
    const decoded = decodeElement(
      inputEl,
      parseXml(
        '<GetOrder xmlns="urn:orders"><choiceField/><allField><second>7</second><first>hi</first></allField><ver>2</ver></GetOrder>',
      ),
      c.types,
    );
    expect(decoded).toEqual({
      choiceField: {},
      allField: { second: 7, first: "hi" },
      tag: "defaultTag",
      ver: 2,
      $attributes: { locale: "en-US" },
    });
  });
});
