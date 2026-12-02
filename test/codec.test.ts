import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import type { Element, Primitive, Type } from "../src/model/index.js";
import { decodeElement, encodeElement, parsePrimitive, schemaFor } from "../src/runtime/codec.js";
import { parseXml } from "../src/xml.js";

const scalar = (primitive: Primitive) => ({ value: { kind: "primitive", primitive } }) as const;
const element: Element = {
  namespace: "urn:test",
  local: "value",
  type: "value",
  min: 1,
  max: 1,
  nillable: false,
};
describe("scalar values", () => {
  it.each<[Primitive, string, unknown]>([
    ["string", "a & b", "a & b"],
    ["boolean", "1", true],
    ["boolean", "false", false],
    ["byte", "-128", -128],
    ["short", "32767", 32767],
    ["int", "-2147483648", -2147483648],
    ["unsignedByte", "255", 255],
    ["unsignedShort", "65535", 65535],
    ["unsignedInt", "4294967295", 4294967295],
    ["integer", "123456789012345678901234567890", 123456789012345678901234567890n],
    ["long", "-9223372036854775808", -9223372036854775808n],
    ["unsignedLong", "18446744073709551615", 18446744073709551615n],
    ["decimal", "12345678901234567890.0010", "12345678901234567890.0010"],
    ["float", "INF", Infinity],
    ["double", "-INF", -Infinity],
    ["double", "NaN", NaN],
    ["date", "2024-02-29+14:00", "2024-02-29+14:00"],
    ["dateTime", "2026-09-16T24:00:00Z", "2026-09-16T24:00:00Z"],
    ["time", "12:30:59.123", "12:30:59.123"],
    ["base64Binary", "AP8=", new Uint8Array([0, 255])],
    ["hexBinary", "00ff", new Uint8Array([0, 255])],
    ["hexBinary", "", new Uint8Array([])],
    ["normalizedString", "a  b", "a  b"],
    ["token", "hello world", "hello world"],
    ["language", "en-US", "en-US"],
    ["NMTOKEN", "item:1.2-a", "item:1.2-a"],
    ["Name", "ns:item_1", "ns:item_1"],
    ["NCName", "item_1", "item_1"],
    ["ID", "id_1", "id_1"],
    ["IDREF", "ref_1", "ref_1"],
    ["anyURI", "https://example.com/a?b=1#c", "https://example.com/a?b=1#c"],
    ["nonPositiveInteger", "0", 0n],
    ["nonPositiveInteger", "-42", -42n],
    ["negativeInteger", "-1", -1n],
    ["nonNegativeInteger", "0", 0n],
    ["nonNegativeInteger", "42", 42n],
    ["positiveInteger", "1", 1n],
    ["duration", "-P1Y2M3DT4H5M6.5S", "-P1Y2M3DT4H5M6.5S"],
    ["gYear", "2024Z", "2024Z"],
    ["gYearMonth", "2024-02+02:00", "2024-02+02:00"],
    ["gMonthDay", "--02-29", "--02-29"],
    ["gDay", "---31-05:00", "---31-05:00"],
    ["gMonth", "--12Z", "--12Z"],
    ["gMonth", "--04--", "--04--"],
  ])("decodes and round-trips %s %s", (primitive, text, value) => {
    expect(parsePrimitive(primitive, text)).toEqual(value);
    expect(
      decodeElement(
        element,
        parseXml(encodeElement(element, value, scalar(primitive))),
        scalar(primitive),
      ),
    ).toEqual(value);
  });
  it.each<[Primitive, string]>([
    ["byte", "128"],
    ["short", "-32769"],
    ["unsignedInt", "4294967296"],
    ["integer", "1.1"],
    ["long", "9223372036854775808"],
    ["boolean", "True"],
    ["decimal", "1e3"],
    ["float", "Infinity"],
    ["date", "2023-02-29"],
    ["date", "0000-01-01"],
    ["dateTime", "2026-09-16T24:01:00"],
    ["time", "12:00:00+14:01"],
    ["base64Binary", "AB=="],
    ["hexBinary", "0f0"],
    ["hexBinary", "GG"],
    ["language", "123"],
    ["NMTOKEN", "a b"],
    ["Name", "1abc"],
    ["NCName", "a:b"],
    ["ID", "a:b"],
    ["IDREF", ""],
    ["anyURI", "https://example.com/%ZZ"],
    ["anyURI", "https://example.com/#a#b"],
    ["nonPositiveInteger", "1"],
    ["negativeInteger", "0"],
    ["nonNegativeInteger", "-1"],
    ["positiveInteger", "0"],
    ["duration", "P"],
    ["duration", "P1DT"],
    ["gYear", "0000"],
    ["gYearMonth", "2024-13"],
    ["gMonthDay", "--02-30"],
    ["gDay", "---32"],
    ["gMonth", "--00"],
  ])("rejects invalid %s %s", (p, text) => expect(() => parsePrimitive(p, text)).toThrow());
  it("rejects invalid runtime types, XML control characters, and out-of-enumeration values", () => {
    expect(() => encodeElement(element, "\u0001", scalar("string"))).toThrow();
    expect(() => encodeElement(element, 1, scalar("integer"))).toThrow();
    const types = {
      value: { kind: "primitive", primitive: "decimal", enumeration: ["1.0"] },
    } as const;
    expect(() => encodeElement(element, "1.00", types)).not.toThrow();
    expect(() => encodeElement(element, "2", types)).toThrow("enumeration");
    expect(Schema.is(schemaFor<string>(element, scalar("string")))(123)).toBe(false);
  });
  it("enforces restriction facets on both encode and decode", () => {
    const strLen: Record<string, Type> = {
      value: { kind: "primitive", primitive: "string", facets: { minLength: 2, maxLength: 4 } },
    };
    expect(decodeElement(element, parseXml('<value xmlns="urn:test">ab</value>'), strLen)).toBe(
      "ab",
    );
    expect(() => encodeElement(element, "a", strLen)).toThrow("minLength");
    expect(() => encodeElement(element, "abcde", strLen)).toThrow("maxLength");
    expect(() =>
      decodeElement(element, parseXml('<value xmlns="urn:test">a</value>'), strLen),
    ).toThrow("minLength");

    const exactBin: Record<string, Type> = {
      value: { kind: "primitive", primitive: "hexBinary", facets: { length: 2 } },
    };
    expect(
      decodeElement(element, parseXml('<value xmlns="urn:test">0A1B</value>'), exactBin),
    ).toEqual(new Uint8Array([0x0a, 0x1b]));
    expect(() => encodeElement(element, new Uint8Array([1]), exactBin)).toThrow("length");

    const pat: Record<string, Type> = {
      value: { kind: "primitive", primitive: "string", facets: { pattern: ["[A-Z]{2}\\d{2}"] } },
    };
    expect(decodeElement(element, parseXml('<value xmlns="urn:test">AB12</value>'), pat)).toBe(
      "AB12",
    );
    expect(() => encodeElement(element, "ab12", pat)).toThrow("pattern");
    expect(() =>
      decodeElement(element, parseXml('<value xmlns="urn:test">AB123</value>'), pat),
    ).toThrow("pattern");

    const wsCollapse: Record<string, Type> = {
      value: { kind: "primitive", primitive: "string", facets: { whiteSpace: "collapse" } },
    };
    expect(
      decodeElement(element, parseXml('<value xmlns="urn:test">  a   b  </value>'), wsCollapse),
    ).toBe("a b");
    expect(() => encodeElement(element, "a  b", wsCollapse)).toThrow("whitespace");

    const bounds: Record<string, Type> = {
      value: {
        kind: "primitive",
        primitive: "decimal",
        facets: {
          minExclusive: "0",
          maxInclusive: "100.5",
          totalDigits: 5,
          fractionDigits: 2,
        },
      },
    };
    expect(
      decodeElement(element, parseXml('<value xmlns="urn:test">0012.340</value>'), bounds),
    ).toBe("0012.340");
    expect(() => encodeElement(element, "0", bounds)).toThrow("minExclusive");
    expect(() => encodeElement(element, "100.51", bounds)).toThrow("maxInclusive");
    expect(() => encodeElement(element, "12.345", bounds)).toThrow("fractionDigits");
    expect(() => encodeElement(element, "99.9999", bounds)).toThrow("totalDigits");

    const intRange: Record<string, Type> = {
      value: {
        kind: "primitive",
        primitive: "int",
        facets: { minInclusive: "1", maxExclusive: "5" },
      },
    };
    expect(decodeElement(element, parseXml('<value xmlns="urn:test">4</value>'), intRange)).toBe(4);
    expect(() => encodeElement(element, 0, intRange)).toThrow("minInclusive");
    expect(() => encodeElement(element, 5, intRange)).toThrow("maxExclusive");
  });
});
describe("structured XML", () => {
  const root: Element = { ...element, type: "root" };
  const types: Record<string, Type> = {
    ...scalar("string"),
    root: {
      kind: "complex",
      elements: [
        { ...element, namespace: "", local: "optional", min: 0, nillable: true },
        { ...element, local: "items", min: 0, max: "unbounded" },
      ],
      attributes: [{ namespace: "urn:attrs", local: "id", type: "value", required: true }],
    },
  };
  it("distinguishes absence, nil, empty text, arrays and namespaced attributes", () => {
    for (const optional of [undefined, null, ""]) {
      const value = {
        ...(optional !== undefined ? { optional } : {}),
        items: ["<escaped>", "b"],
        $attributes: { id: "a\tb\nc\r" },
      };
      expect(decodeElement(root, parseXml(encodeElement(root, value, types)), types)).toEqual(
        value,
      );
    }
    expect(
      decodeElement(
        root,
        parseXml('<p:value xmlns:p="urn:test" xmlns:a="urn:attrs" a:id="x"/>'),
        types,
      ),
    ).toEqual({ items: [], $attributes: { id: "x" } });
  });
  it("rejects wrong order, unknown members, wrong nil, and missing required attributes", () => {
    for (const text of [
      "<p:items>a</p:items><optional/>",
      "<unknown/>",
      '<optional xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:nil="true">x</optional>',
    ])
      expect(() =>
        decodeElement(
          root,
          parseXml(`<p:value xmlns:p="urn:test" xmlns:a="urn:attrs" a:id="x">${text}</p:value>`),
          types,
        ),
      ).toThrow();
    expect(() => decodeElement(root, parseXml('<value xmlns="urn:test"/>'), types)).toThrow(
      "attribute",
    );
    expect(() =>
      encodeElement(root, { items: [], extra: true, $attributes: { id: "x" } }, types),
    ).toThrow("Unexpected property");
  });
  it("does not treat prototype properties as supplied values", () => {
    expect(() =>
      encodeElement(root, Object.create({ items: [], $attributes: { id: "x" } }), types),
    ).toThrow();
  });
});

describe("simpleContent, choice, all, default and fixed", () => {
  it("encodes and decodes simpleContent with and without attributes", () => {
    const types: Record<string, Type> = {
      dec: { kind: "primitive", primitive: "decimal" },
      str: { kind: "primitive", primitive: "string" },
      price: {
        kind: "simpleContent",
        base: "dec",
        attributes: [
          { namespace: "", local: "currency", type: "str", required: true },
          { namespace: "urn:meta", local: "note", type: "str", required: false },
        ],
      },
      optPrice: {
        kind: "simpleContent",
        base: "dec",
        attributes: [{ namespace: "", local: "currency", type: "str", required: false }],
      },
    };
    const priceEl: Element = {
      namespace: "urn:test",
      local: "price",
      type: "price",
      min: 1,
      max: 1,
      nillable: false,
    };
    const optPriceEl: Element = { ...priceEl, type: "optPrice", nillable: true };

    const val = { $value: "19.99", $attributes: { currency: "USD", note: "sale" } };
    const xml = encodeElement(priceEl, val, types);
    expect(decodeElement(priceEl, parseXml(xml), types)).toEqual(val);

    // Optional attributes omitted -> $attributes omitted on decode
    const bare = { $value: "5.00" };
    expect(
      decodeElement(optPriceEl, parseXml(encodeElement(optPriceEl, bare, types)), types),
    ).toEqual(bare);

    // Nillable simpleContent
    expect(decodeElement(optPriceEl, parseXml(encodeElement(optPriceEl, null, types)), types)).toBe(
      null,
    );

    // Missing required attribute or missing $value or unexpected child
    expect(() => encodeElement(priceEl, { $value: "1.00" }, types)).toThrow("Missing attribute");
    expect(() => encodeElement(priceEl, { $attributes: { currency: "USD" } }, types)).toThrow(
      "Missing $value",
    );
    expect(() =>
      decodeElement(
        priceEl,
        parseXml('<price xmlns="urn:test" currency="USD"><child/></price>'),
        types,
      ),
    ).toThrow("Unexpected element");
  });

  it("validates choice compositor on encode and decode", () => {
    const types: Record<string, Type> = {
      ...scalar("string"),
      reqChoice: {
        kind: "complex",
        compositor: "choice",
        elements: [
          { ...element, namespace: "", local: "a", min: 1, max: 1 },
          { ...element, namespace: "", local: "b", min: 1, max: 2 },
        ],
        attributes: [],
      },
      optChoice: {
        kind: "complex",
        compositor: "choice",
        elements: [
          { ...element, namespace: "", local: "a", min: 0, max: 1 },
          { ...element, namespace: "", local: "b", min: 0, max: 1 },
        ],
        attributes: [],
      },
    };
    const reqEl: Element = { ...element, type: "reqChoice" };
    const optEl: Element = { ...element, type: "optChoice" };

    expect(
      decodeElement(reqEl, parseXml(encodeElement(reqEl, { a: "hello" }, types)), types),
    ).toEqual({ a: "hello" });
    expect(
      decodeElement(reqEl, parseXml(encodeElement(reqEl, { b: ["x", "y"] }, types)), types),
    ).toEqual({ b: ["x", "y"] });

    // 0 branches on required choice fails; 2 branches fails
    expect(() => encodeElement(reqEl, {}, types)).toThrow("choice");
    expect(() => encodeElement(reqEl, { a: "x", b: ["y"] }, types)).toThrow("choice");
    expect(() => decodeElement(reqEl, parseXml('<value xmlns="urn:test"/>'), types)).toThrow(
      "choice",
    );
    expect(() =>
      decodeElement(
        reqEl,
        parseXml('<value xmlns="urn:test"><a xmlns="">1</a><b xmlns="">2</b></value>'),
        types,
      ),
    ).toThrow("choice");
    expect(() =>
      decodeElement(reqEl, parseXml('<value xmlns="urn:test"><c xmlns="">1</c></value>'), types),
    ).toThrow("Unexpected element");

    // Optional choice allows 0 or 1 branch, rejects 2
    expect(decodeElement(optEl, parseXml(encodeElement(optEl, {}, types)), types)).toEqual({});
    expect(decodeElement(optEl, parseXml(encodeElement(optEl, { b: "ok" }, types)), types)).toEqual(
      { b: "ok" },
    );
    expect(() => encodeElement(optEl, { a: "1", b: "2" }, types)).toThrow("choice");
  });

  it("decodes all compositor in any order and enforces cardinality", () => {
    const types: Record<string, Type> = {
      ...scalar("string"),
      allType: {
        kind: "complex",
        compositor: "all",
        elements: [
          { ...element, namespace: "", local: "a", min: 1, max: 1 },
          { ...element, namespace: "", local: "b", min: 1, max: 1 },
          { ...element, namespace: "", local: "c", min: 0, max: 1, default: "def" },
        ],
        attributes: [],
      },
    };
    const allEl: Element = { ...element, type: "allType" };

    // Out-of-order XML with omitted optional defaulted element
    expect(
      decodeElement(
        allEl,
        parseXml('<value xmlns="urn:test"><b xmlns="">2</b><a xmlns="">1</a></value>'),
        types,
      ),
    ).toEqual({ b: "2", a: "1", c: "def" });

    // Round-trip
    const full = { a: "1", b: "2", c: "3" };
    expect(decodeElement(allEl, parseXml(encodeElement(allEl, full, types)), types)).toEqual(full);

    // Reject missing required, duplicate, unknown
    expect(() =>
      decodeElement(allEl, parseXml('<value xmlns="urn:test"><a xmlns="">1</a></value>'), types),
    ).toThrow("Missing required");
    expect(() =>
      decodeElement(
        allEl,
        parseXml(
          '<value xmlns="urn:test"><a xmlns="">1</a><a xmlns="">2</a><b xmlns="">3</b></value>',
        ),
        types,
      ),
    ).toThrow("Duplicate");
    expect(() =>
      decodeElement(
        allEl,
        parseXml(
          '<value xmlns="urn:test"><a xmlns="">1</a><b xmlns="">2</b><x xmlns="">3</x></value>',
        ),
        types,
      ),
    ).toThrow("Unexpected");
  });

  it("applies default values on missing decode and validates fixed values on encode/decode", () => {
    const types: Record<string, Type> = {
      str: { kind: "primitive", primitive: "string" },
      int: { kind: "primitive", primitive: "int" },
      dec: { kind: "primitive", primitive: "decimal" },
      box: {
        kind: "complex",
        elements: [
          {
            namespace: "",
            local: "label",
            type: "str",
            min: 0,
            max: 1,
            nillable: false,
            default: "untitled",
          },
          {
            namespace: "",
            local: "version",
            type: "dec",
            min: 1,
            max: 1,
            nillable: false,
            fixed: "1.0",
          },
        ],
        attributes: [
          { namespace: "", local: "lang", type: "str", required: false, default: "en" },
          { namespace: "", local: "code", type: "int", required: false, fixed: "42" },
        ],
      },
    };
    const boxEl: Element = { ...element, type: "box" };

    // Missing optional element + missing optional attributes get default/fixed
    expect(
      decodeElement(
        boxEl,
        parseXml('<value xmlns="urn:test"><version xmlns="">1.00</version></value>'),
        types,
      ),
    ).toEqual({
      label: "untitled",
      version: "1.00",
      $attributes: { lang: "en", code: 42 },
    });

    // Empty element <label/> gets default
    expect(
      decodeElement(
        boxEl,
        parseXml(
          '<value xmlns="urn:test"><label xmlns=""/><version xmlns="">1.0</version></value>',
        ),
        types,
      ),
    ).toEqual({
      label: "untitled",
      version: "1.0",
      $attributes: { lang: "en", code: 42 },
    });

    // Fixed value validation on encode and decode
    expect(() =>
      encodeElement(boxEl, { version: "1.00", $attributes: { code: 42 } }, types),
    ).not.toThrow();
    expect(() => encodeElement(boxEl, { version: "2.0" }, types)).toThrow("fixed");
    expect(() =>
      encodeElement(boxEl, { version: "1.0", $attributes: { code: 99 } }, types),
    ).toThrow("fixed");
    expect(() =>
      decodeElement(
        boxEl,
        parseXml('<value xmlns="urn:test"><version xmlns="">2.0</version></value>'),
        types,
      ),
    ).toThrow("fixed");
    expect(() =>
      decodeElement(
        boxEl,
        parseXml('<value xmlns="urn:test" code="99"><version xmlns="">1.0</version></value>'),
        types,
      ),
    ).toThrow("fixed");
  });
});
