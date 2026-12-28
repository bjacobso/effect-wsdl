import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { Effect, Layer, Schema } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { makeHttpApi } from "../src/http-api/index.js";
import { generate, load, memoryLoader } from "../src/index.js";
import type { Contract } from "../src/model/index.js";
import { decodeElement, encodeElement } from "../src/runtime/codec.js";
import { XmlElement, xmlAny, xmlElement, xmlToString } from "../src/runtime/index.js";
import { makeRuntimeMock } from "../src/testing/index.js";
import { sampleElement } from "../src/testing/sample.js";
import { parseXml } from "../src/xml.js";

const exec = promisify(execFile);
const LAX = '<xs:any minOccurs="0" maxOccurs="unbounded" processContents="lax"/>';
const wsdl = (content: string, extra = "") => `
<w:definitions xmlns:w="http://schemas.xmlsoap.org/wsdl/" xmlns:soap="http://schemas.xmlsoap.org/wsdl/soap/" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:t="urn:parcels" targetNamespace="urn:parcels">
  <w:types><xs:schema targetNamespace="urn:parcels" elementFormDefault="qualified">${extra}
    <xs:element name="Parcel"><xs:complexType>${content}</xs:complexType></xs:element>
  </xs:schema></w:types>
  <w:message name="M"><w:part name="body" element="t:Parcel"/></w:message>
  <w:portType name="P"><w:operation name="Send"><w:input message="t:M"/><w:output message="t:M"/></w:operation></w:portType>
  <w:binding name="B" type="t:P"><soap:binding transport="http://schemas.xmlsoap.org/soap/http"/><w:operation name="Send"><soap:operation soapAction="urn:send"/><w:input><soap:body use="literal"/></w:input><w:output><soap:body use="literal"/></w:output></w:operation></w:binding>
  <w:service name="Parcels"><w:port name="Main" binding="t:B"><soap:address location="https://parcels.test/"/></w:port></w:service>
</w:definitions>`;
const parse = (text: string, more: Record<string, string> = {}) =>
  Effect.runPromise(
    load("https://fixtures.test/p.wsdl").pipe(
      Effect.provide(memoryLoader({ "https://fixtures.test/p.wsdl": text, ...more })),
    ),
  );
const sequence = (particles: string) => `<xs:sequence>${particles}</xs:sequence>`;
const compile = (content: string, extra = "") => parse(wsdl(content, extra));
const decode = (c: Contract, body: string): unknown =>
  decodeElement(
    c.ports[0]!.operations[0]!.input,
    parseXml(`<Parcel xmlns="urn:parcels">${body}</Parcel>`),
    c.types,
  );
const encode = (c: Contract, value: unknown) =>
  encodeElement(c.ports[0]!.operations[0]!.input, value, c.types);
const wrap = (body: string) => `<v:Parcel xmlns:v="urn:parcels">${body}</v:Parcel>`;
const diagnostic = async (content: string, extra = "") =>
  (await compile(content, extra)).ports[0]!.diagnostics.map((d) => d.message);

const open = await compile(sequence(LAX));

describe("wire format", () => {
  const el = (namespace: string, local: string, children: unknown[] = []) => ({
    namespace,
    local,
    attributes: [],
    children,
  });

  // Each case is hand-written: the document received, its value, and the document sent.
  it.each([
    ["nothing", "", [], ""],
    [
      "a namespaced child",
      '<p:Box xmlns:p="urn:box"/>',
      [el("urn:box", "Box")],
      '<Box xmlns="urn:box"/>',
    ],
    [
      "a child without a namespace under a default namespace",
      '<Box xmlns=""><Lid/></Box>',
      [el("", "Box", [el("", "Lid")])],
      '<Box xmlns=""><Lid/></Box>',
    ],
    [
      "nesting that leaves and re-enters namespaces",
      '<a:A xmlns:a="urn:a"><b:B xmlns:b="urn:b"><C xmlns=""><a:D/></C></b:B></a:A>',
      [el("urn:a", "A", [el("urn:b", "B", [el("", "C", [el("urn:a", "D")])])])],
      '<A xmlns="urn:a"><B xmlns="urn:b"><C xmlns=""><D xmlns="urn:a"/></C></B></A>',
    ],
    [
      "repeated and mixed names in order",
      '<Box xmlns="urn:b">1</Box><Bag xmlns="urn:b"/><Box xmlns="urn:b">2</Box>',
      [el("urn:b", "Box", ["1"]), el("urn:b", "Bag"), el("urn:b", "Box", ["2"])],
      '<Box xmlns="urn:b">1</Box><Bag xmlns="urn:b"/><Box xmlns="urn:b">2</Box>',
    ],
    [
      "text interleaved with elements, including whitespace",
      '<P xmlns="urn:b"> one <I>two</I>\n three </P>',
      [el("urn:b", "P", [" one ", el("urn:b", "I", ["two"]), "\n three "])],
      '<P xmlns="urn:b"> one <I>two</I>\n three </P>',
    ],
    [
      "escaped text, with CDATA decoded and comments and instructions dropped",
      '<P xmlns="urn:b">&lt;a&gt; &amp;<!-- gone --><![CDATA[ <b> ]]><?gone too?>&#13;</P>',
      [el("urn:b", "P", ["<a> & <b> \r"])],
      '<P xmlns="urn:b">&lt;a&gt; &amp; &lt;b&gt; &#13;</P>',
    ],
  ])("round-trips %s", (_, received, $any, sent) => {
    expect(decode(open, received)).toEqual({ $any });
    expect(encode(open, { $any })).toBe(wrap(sent));
    expect(decode(open, sent)).toEqual({ $any });
  });

  it("keeps attributes, qualifying them with declared prefixes", () => {
    const received =
      '<Box xmlns="urn:b" xmlns:q="urn:q" id="1" q:id="&lt;&quot;&#10;" xml:lang="en"/>';
    const value = {
      $any: [
        {
          namespace: "urn:b",
          local: "Box",
          attributes: [
            { namespace: "", local: "id", value: "1" },
            { namespace: "urn:q", local: "id", value: '<"\n' },
            { namespace: "http://www.w3.org/XML/1998/namespace", local: "lang", value: "en" },
          ],
          children: [],
        },
      ],
    };
    expect(decode(open, received)).toEqual(value);
    expect(encode(open, value)).toBe(
      wrap('<Box xmlns="urn:b" xmlns:n0="urn:q" id="1" n0:id="&lt;&quot;&#10;" xml:lang="en"/>'),
    );
  });

  it("keeps xsi:type and xsi:nil as attributes, with the prefixes their values need", () => {
    const xsi = "http://www.w3.org/2001/XMLSchema-instance";
    const received = `<Box xmlns="urn:b" xmlns:xsi="${xsi}" xmlns:k="urn:kinds" xmlns:unused="urn:u" xsi:type="k:Crate" xsi:nil="true"/>`;
    const value = decode(open, received);
    expect(value).toEqual({
      $any: [
        {
          namespace: "urn:b",
          local: "Box",
          attributes: [
            { namespace: xsi, local: "type", value: "k:Crate" },
            { namespace: xsi, local: "nil", value: "true" },
          ],
          children: [],
          prefixes: [{ prefix: "k", namespace: "urn:kinds" }],
        },
      ],
    });
    expect(encode(open, value)).toBe(
      wrap(
        `<Box xmlns:k="urn:kinds" xmlns="urn:b" xmlns:xsi="${xsi}" xsi:type="k:Crate" xsi:nil="true"/>`,
      ),
    );
  });

  it("keeps an unprefixed xsi:type in its default namespace", () => {
    const xsi = "http://www.w3.org/2001/XMLSchema-instance";
    const value = decode(
      open,
      `<b:Box xmlns:b="urn:b" xmlns="urn:kinds" xmlns:xsi="${xsi}" xsi:type="Crate"/>`,
    );
    expect(value).toMatchObject({ $any: [{ prefixes: [{ prefix: "", namespace: "urn:kinds" }] }] });
    expect(encode(open, value)).toBe(
      wrap(`<n0:Box xmlns="urn:kinds" xmlns:n0="urn:b" xmlns:xsi="${xsi}" xsi:type="Crate"/>`),
    );
    expect(
      decode(open, `<Box xmlns="urn:b" xmlns:xsi="${xsi}" xsi:type="Crate"/>`),
    ).not.toHaveProperty("$any.0.prefixes");
  });

  it("survives the envelope's own prefixes meaning something else", async () => {
    const received =
      '<s:A xmlns:s="urn:s" xmlns:v="urn:v" v:x="1" ref="v:thing"><v:B>s:thing</v:B></s:A>';
    const { $any } = decode(open, received) as { $any: readonly XmlElement[] };
    expect($any[0]!.prefixes).toEqual([{ prefix: "v", namespace: "urn:v" }]);
    const mock = await Effect.runPromise(
      makeRuntimeMock(open, { Send: (input: unknown) => Effect.succeed(input) }),
    );
    expect(await Effect.runPromise(mock.client.call("Send", { $any }))).toEqual({ $any });
  });

  it("applies parser limits and DTD rules inside wildcard content", () => {
    const nested = (n: number) => `${'<a xmlns="">'.repeat(n)}${"</a>".repeat(n)}`;
    expect(() => decode(open, nested(127))).not.toThrow();
    expect(() => decode(open, nested(128))).toThrow("depth limit");
    expect(() => decode(open, '<a xmlns="">&custom;</a>')).toThrow("Unsupported entity");
    expect(() => decode(open, "<!DOCTYPE a><a/>")).toThrow("DTDs");
    let deep = xmlElement("a");
    for (let i = 0; i < 200; i++) deep = xmlElement("a", {}, [deep]);
    expect(() => encode(open, { $any: [deep] })).toThrow("nesting limit");
  });
});

describe("invalid content", () => {
  const box = xmlElement("{urn:b}Box");
  it.each<[string, unknown, string]>([
    ["a missing property", {}, "Expected array $any"],
    ["a non-array", { $any: box }, "Expected array $any"],
    ["text", { $any: ["text"] }, "Expected XML element"],
    ["an unknown property", { $any: [{ ...box, text: "x" }] }, "Unexpected property"],
    ["an invalid name", { $any: [{ ...box, local: "a b" }] }, "Invalid XML name"],
    ["markup in a name", { $any: [{ ...box, local: "a/><b" }] }, "Invalid XML name"],
    ["an invalid character", { $any: [{ ...box, children: ["\u0000"] }] }, "Invalid XML char"],
    [
      "a namespace declaration as an attribute",
      { $any: [xmlElement("a", { xmlns: "urn:x" })] },
      "not attributes",
    ],
    [
      "a duplicate attribute",
      {
        $any: [
          {
            ...box,
            attributes: [1, 2].map((n) => ({ namespace: "", local: "id", value: `${n}` })),
          },
        ],
      },
      "Duplicate XML attribute",
    ],
    [
      "an undeclared xsi:type prefix",
      {
        $any: [xmlElement("a", { "{http://www.w3.org/2001/XMLSchema-instance}type": "k:Crate" })],
      },
      "undeclared prefix k",
    ],
    [
      "a reserved prefix",
      { $any: [{ ...box, prefixes: [{ prefix: "xml", namespace: "urn:x" }] }] },
      "Reserved XML prefix",
    ],
    [
      "an unbound prefix",
      { $any: [{ ...box, prefixes: [{ prefix: "k", namespace: "" }] }] },
      "needs a namespace",
    ],
  ])("rejects %s when encoding", (_, value, message) => {
    expect(() => encode(open, value)).toThrow(message);
  });

  it("rejects text beside wildcard elements", () => {
    expect(() => decode(open, 'text<Box xmlns="urn:b"/>')).toThrow("Unexpected mixed content");
  });

  const any = (attributes: string) =>
    compile(sequence(`<xs:any processContents="skip" ${attributes}/>`));
  it.each([
    ['namespace="##any"', ["urn:parcels", "urn:b", ""], []],
    ['namespace="##other"', ["urn:b"], ["urn:parcels", ""]],
    ['namespace="##targetNamespace"', ["urn:parcels"], ["urn:b", ""]],
    ['namespace="##local"', [""], ["urn:parcels", "urn:b"]],
    ['namespace="##local urn:b"', ["", "urn:b"], ["urn:parcels", "urn:c"]],
    ['namespace=" ##targetNamespace&#10;urn:c "', ["urn:parcels", "urn:c"], ["urn:b", ""]],
  ])("enforces %s in both directions", async (constraint, admitted, refused) => {
    const c = await any(constraint);
    for (const namespace of admitted) {
      const value = { $any: [xmlElement(`{${namespace}}Box`)] };
      expect(decode(c, `<Box xmlns="${namespace}"/>`)).toEqual(value);
      expect(encode(c, value)).toBe(wrap(`<Box xmlns="${namespace}"/>`));
    }
    for (const namespace of refused) {
      expect(() => decode(c, `<Box xmlns="${namespace}"/>`)).toThrow("Wildcard does not permit");
      expect(() => encode(c, { $any: [xmlElement(`{${namespace}}Box`)] })).toThrow(
        "Wildcard does not permit",
      );
    }
  });

  it.each([
    ["", [1], [0, 2]],
    ['minOccurs="0"', [0, 1], [2]],
    ['minOccurs="2" maxOccurs="3"', [2, 3], [1, 4]],
    ['minOccurs="1" maxOccurs="unbounded"', [1, 9], [0]],
  ])("enforces occurrence %j in both directions", async (bounds, admitted, refused) => {
    const c = await any(bounds);
    const wildcard = Object.values(c.types).flatMap((t) =>
      t.kind === "complex" && t.any ? [t.any] : [],
    )[0]!;
    const valid = Schema.is(xmlAny(wildcard));
    const items = (n: number) => Array.from({ length: n }, () => box);
    for (const n of admitted) {
      expect(decode(c, '<Box xmlns="urn:b"/>'.repeat(n))).toEqual({ $any: items(n) });
      expect(() => encode(c, { $any: items(n) })).not.toThrow();
      expect(valid(items(n))).toBe(true);
    }
    for (const n of refused) {
      expect(() => decode(c, '<Box xmlns="urn:b"/>'.repeat(n))).toThrow("occurrence");
      expect(() => encode(c, { $any: items(n) })).toThrow("occurrence");
      expect(valid(items(n))).toBe(false);
    }
  });

  it("resolves ##targetNamespace and ##other in a chameleon include to the includer", async () => {
    const text = wsdl('<xs:sequence><xs:element name="In" type="t:Inner"/></xs:sequence>').replace(
      "<xs:element",
      '<xs:include schemaLocation="https://fixtures.test/inner.xsd"/><xs:element',
    );
    const inner = (ns: string) =>
      `<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" elementFormDefault="qualified"><xs:complexType name="Inner"><xs:sequence><xs:any namespace="${ns}" processContents="lax"/></xs:sequence></xs:complexType></xs:schema>`;
    const at = "https://fixtures.test/inner.xsd";
    const own = await parse(text, { [at]: inner("##targetNamespace") });
    expect(() => decode(own, "<In><Box/></In>")).not.toThrow();
    const other = await parse(text, { [at]: inner("##other") });
    expect(() => decode(other, "<In><Box/></In>")).toThrow("Wildcard does not permit");
  });
});

describe("placement", () => {
  const note = '<xs:element name="Note" type="xs:string" minOccurs="0"/>';
  const optionalNote = { $any: [xmlElement("{urn:b}Box")] };

  it("matches declared elements first, and gives the wildcard the rest", async () => {
    const c = await compile(sequence(note + LAX));
    expect(decode(c, '<Box xmlns="urn:b"/>')).toEqual(optionalNote);
    expect(decode(c, "<Note>a</Note><Note>b</Note>")).toEqual({
      Note: "a",
      $any: [xmlElement("{urn:parcels}Note", {}, "b")],
    });
    expect(decode(c, '<Box xmlns="urn:b"/><Note>b</Note>')).toEqual({
      $any: [xmlElement("{urn:b}Box"), xmlElement("{urn:parcels}Note", {}, "b")],
    });
  });

  it("refuses to send wildcard content that would be read as a declared element", async () => {
    const c = await compile(sequence(note + LAX));
    const $any = [xmlElement("{urn:parcels}Note", {}, "b")];
    expect(() => encode(c, { $any })).toThrow("cannot start with declared element Note");
    expect(decode(c, "<Note>a</Note><Note>b</Note>")).toEqual({ Note: "a", $any });
    expect(encode(c, { Note: "a", $any })).toBe(
      wrap('<v:Note xmlns:v="urn:parcels">a</v:Note><Note xmlns="urn:parcels">b</Note>'),
    );
  });

  it("follows a nested choice, a nested sequence, and an extended base", async () => {
    const choice =
      '<xs:choice><xs:element name="A" type="xs:string"/><xs:element name="B" type="xs:string"/></xs:choice>';
    for (const c of [
      await compile(sequence(choice + sequence(LAX))),
      await compile(
        `<xs:complexContent><xs:extension base="t:Base">${sequence(LAX)}</xs:extension></xs:complexContent>`,
        `<xs:complexType name="Base">${choice}</xs:complexType>`,
      ),
    ]) {
      const value = { B: "b", $any: [xmlElement("{urn:b}Box")] };
      expect(decode(c, '<B>b</B><Box xmlns="urn:b"/>')).toEqual(value);
      expect(encode(c, value)).toBe(wrap('<v:B xmlns:v="urn:parcels">b</v:B><Box xmlns="urn:b"/>'));
      expect(() => decode(c, '<Box xmlns="urn:b"/>')).toThrow("choice");
    }
  });

  it("inherits a wildcard through an extension that adds only attributes", async () => {
    const c = await compile(
      '<xs:complexContent><xs:extension base="t:Base"><xs:attribute name="id" type="xs:string"/></xs:extension></xs:complexContent>',
      `<xs:complexType name="Base">${sequence(LAX)}</xs:complexType>`,
    );
    const value = { $attributes: { id: "1" }, ...optionalNote };
    expect(encode(c, value)).toBe(
      '<v:Parcel xmlns:v="urn:parcels" id="1"><Box xmlns="urn:b"/></v:Parcel>',
    );
  });

  const base = `<xs:complexType name="Base">${sequence(LAX)}</xs:complexType>`;
  const derive = (how: string, body: string) =>
    `<xs:complexContent><xs:${how} base="t:Base">${body}</xs:${how}></xs:complexContent>`;
  it.each([
    ["an element after it", sequence(LAX + note), "", "must be the last particle"],
    ["another wildcard after it", sequence(LAX + LAX), "", "must be the last particle"],
    ["an element after its nested sequence", sequence(sequence(LAX) + note), "", "last particle"],
    ["a choice", `<xs:choice>${note}${LAX}</xs:choice>`, "", "xs:any inside xs:choice"],
    [
      "a sequence in a choice",
      `<xs:choice>${note}${sequence(LAX)}</xs:choice>`,
      "",
      "xs:any inside xs:choice",
    ],
    [
      "a choice in a sequence",
      sequence(`<xs:choice>${note}${LAX}</xs:choice>`),
      "",
      "xs:any inside xs:choice",
    ],
    ["xs:all", `<xs:all>${note}${LAX}</xs:all>`, "", "Unsupported any"],
    ["an extension adding elements", derive("extension", sequence(note)), base, "ends with xs:any"],
    [
      "an extension adding a wildcard",
      derive("extension", sequence(LAX)),
      base,
      "ends with xs:any",
    ],
    [
      "a restriction",
      derive("restriction", sequence(LAX)),
      base,
      "Restricting content with xs:any",
    ],
    ["default (strict) processing", sequence("<xs:any/>"), "", 'processContents="strict"'],
    [
      "explicit strict processing",
      sequence('<xs:any processContents="strict"/>'),
      "",
      'processContents="strict"',
    ],
    [
      "an invalid processContents",
      sequence('<xs:any processContents="loose"/>'),
      "",
      "Invalid processContents",
    ],
    [
      "##any in a list",
      sequence('<xs:any processContents="lax" namespace="##any urn:b"/>'),
      "",
      "Invalid wildcard namespace",
    ],
    [
      "reversed bounds",
      sequence('<xs:any processContents="lax" minOccurs="2"/>'),
      "",
      "occurrence range",
    ],
  ])("diagnoses %s at load", async (_, content, extra, message) => {
    const messages = await diagnostic(content, extra);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain(message);
  });
});

describe("arbitrary trees", () => {
  const name = fc.constantFrom("a", "Box", "_x", "é", "xsi", "n0", "constructor");
  const namespace = fc.constantFrom(
    "",
    "urn:a",
    "urn:b",
    "urn:parcels",
    "http://x.test/?a=1&b='2'",
  );
  // Colons are excluded only because prefixes in scope are recorded; see the prefix tests.
  const text = fc
    .string({ unit: "grapheme" })
    .filter((s) => !/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.test(s))
    .map((s) => s.replaceAll(":", ";"));
  const { tree } = fc.letrec<{ tree: XmlElement }>((tie) => ({
    tree: fc.record({
      namespace,
      local: name,
      attributes: fc.uniqueArray(fc.record({ namespace, local: name, value: text }), {
        maxLength: 4,
        selector: (a) => `{${a.namespace}}${a.local}`,
      }),
      children: fc
        .array(fc.oneof({ maxDepth: 4, withCrossShrink: true }, text, tie("tree")), {
          maxLength: 4,
        })
        // Text has no boundaries on the wire, so the canonical form merges neighbours.
        .map((items) =>
          items.reduce<(XmlElement | string)[]>((out, item) => {
            const previous = out.at(-1);
            if (item === "") return out;
            if (typeof item === "string" && typeof previous === "string")
              out[out.length - 1] = previous + item;
            else out.push(item);
            return out;
          }, []),
        ),
    }),
  }));
  it("survive encoding, parsing, and the schema", () => {
    const valid = Schema.is(XmlElement);
    fc.assert(
      fc.property(fc.array(tree, { maxLength: 3 }), ($any) => {
        expect($any.every((e) => valid(e))).toBe(true);
        const xml = encode(open, { $any });
        expect(
          decodeElement(open.ports[0]!.operations[0]!.input, parseXml(xml), open.types),
        ).toEqual({ $any });
      }),
      { numRuns: 300 },
    );
  });
});

describe("helpers", () => {
  it("builds and serializes elements", () => {
    const element = xmlElement("{urn:b}Box", { size: "2", "{urn:q}id": "x" }, [
      "a",
      xmlElement("Lid", {}, "<b>"),
    ]);
    expect(element).toEqual({
      namespace: "urn:b",
      local: "Box",
      attributes: [
        { namespace: "", local: "size", value: "2" },
        { namespace: "urn:q", local: "id", value: "x" },
      ],
      children: ["a", { namespace: "", local: "Lid", attributes: [], children: ["<b>"] }],
    });
    expect(xmlToString(element)).toBe(
      '<Box xmlns="urn:b" xmlns:n0="urn:q" size="2" n0:id="x">a<Lid xmlns="">&lt;b&gt;</Lid></Box>',
    );
    for (const bad of ["", "a:b", "{urn:b}", "{urn:b", "1a"])
      expect(() => xmlElement(bad)).toThrow("Invalid XML name");
  });
});

describe("surfaces", () => {
  const $any = [
    xmlElement("{urn:b}Box", { id: "1" }, [" a ", xmlElement("Lid", {}, "<&>"), "b"]),
    xmlElement("Loose"),
  ];

  it("samples an empty wildcard, or the fewest elements it needs", async () => {
    const root = (c: Contract) => c.ports[0]!.operations[0]!.input;
    expect(sampleElement(root(open), open.types)).toEqual({ $any: [] });
    expect(sampleElement(root(open), open.types, { $any })).toEqual({ $any });
    const c = await compile(
      sequence('<xs:any processContents="lax" minOccurs="2" maxOccurs="2" namespace="urn:b"/>'),
    );
    expect(sampleElement(root(c), c.types)).toEqual({
      $any: [xmlElement("{urn:b}sample"), xmlElement("{urn:b}sample")],
    });
  });

  it("bridges JSON to SOAP and back, with a recursive schema", async () => {
    const mock = await Effect.runPromise(
      makeRuntimeMock(open, { Send: (input: unknown) => Effect.succeed(input) }),
    );
    const bridge = await Effect.runPromise(makeHttpApi(open, {}));
    const schemas = (bridge.openApi as { components: { schemas: Record<string, unknown> } })
      .components.schemas;
    expect(schemas.XmlElement).toMatchObject({
      type: "object",
      required: ["namespace", "local", "attributes", "children"],
      additionalProperties: false,
    });
    expect(JSON.stringify(schemas.XmlElement)).toContain("#/components/schemas/XmlElement");
    const web = HttpRouter.toWebHandler(
      bridge.layer.pipe(
        Layer.provide(mock.httpClientLayer),
        Layer.provide(HttpServer.layerServices),
      ),
    );
    try {
      const post = (body: unknown) =>
        web.handler(
          new Request("http://rest.test/soap/Send", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        );
      const response = await post({ $any });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ $any });
      expect((await post({ $any: [{ local: "Box" }] })).status).toBe(400);
      expect((await post({ $any: [{ ...$any[0], local: "a b" }] })).status).toBe(400);
      expect(mock.calls).toHaveLength(1);
    } finally {
      await web.dispose();
    }
  });

  it("generates one shared type, usable from the client and its mock", async () => {
    const temp = await mkdtemp(join(tmpdir(), "wsdl-any-"));
    try {
      const contract = await compile(
        sequence(
          `<xs:element name="XmlElement" type="t:XmlElement"/><xs:any namespace="##other" processContents="lax" minOccurs="0" maxOccurs="2"/>`,
        ),
        '<xs:complexType name="XmlElement"><xs:sequence/></xs:complexType>',
      );
      const { files } = await Effect.runPromise(generate(contract));
      expect(files["schemas.ts"]).toContain(
        'import { xmlAny, type XmlElement } from "effect-wsdl/runtime";',
      );
      expect(files["schemas.ts"]).toContain("readonly $any: ReadonlyArray<XmlElement>;");
      expect(files["schemas.ts"]).toContain("export type XmlElement_2 =");
      await mkdir(join(temp, "gen"));
      await mkdir(join(temp, "node_modules"));
      for (const [path, text] of Object.entries(files))
        await writeFile(join(temp, "gen", path), text);
      await writeFile(join(temp, "package.json"), '{"type":"module"}');
      await symlink(resolve("."), join(temp, "node_modules/effect-wsdl"));
      await symlink(resolve("node_modules/effect"), join(temp, "node_modules/effect"));
      await symlink(resolve("node_modules/@types"), join(temp, "node_modules/@types"));
      await writeFile(
        join(temp, "use.ts"),
        `import { Effect, Schema } from "effect";
import { xmlElement } from "effect-wsdl/runtime";
import { ParcelsClient, SendInput } from "./gen/index.js";
import { ParcelsClientMock } from "./gen/testing.js";
const box = xmlElement("{urn:b}Box", { id: "1" }, "hi");
const mock = ParcelsClientMock.make({ send: (input) => Effect.succeed({ ...input, $any: [...input.$any, box] }) });
const reply = await Effect.runPromise(Effect.gen(function* () {
  const client = yield* ParcelsClient;
  return yield* client.send({ XmlElement: {}, $any: [box] });
}).pipe(Effect.provide(mock.layer)));
// @ts-expect-error text is not an element
const bad: SendInput = { XmlElement: {}, $any: ["text"] };
const is = Schema.is(SendInput);
console.log(JSON.stringify([reply.$any.map((e) => e.children), ParcelsClientMock.sample("send").$any, is(reply), is(bad),
  is({ XmlElement: {}, $any: [xmlElement("Local")] }), is({ XmlElement: {}, $any: [box, box, box] })]));
`,
      );
      await exec(
        process.execPath,
        [
          resolve("node_modules/typescript/bin/tsc"),
          ..."--ignoreConfig --strict --exactOptionalPropertyTypes --noUncheckedIndexedAccess --skipLibCheck --target ES2022 --module NodeNext --types node --outDir out use.ts".split(
            " ",
          ),
        ],
        { cwd: temp },
      ).catch((e: { stdout?: string }) => {
        throw new Error(e.stdout);
      });
      const { stdout } = await exec(process.execPath, [join(temp, "out/use.js")], { cwd: temp });
      expect(JSON.parse(stdout)).toEqual([[["hi"], ["hi"]], [], true, false, false, false]);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }, 60000);
});
