import { Effect, Option, Result, Schema } from "effect";
import { describe, expect, expectTypeOf, it } from "vitest";
import { XmlAny, XmlParseError } from "../src/runtime/index.js";

const XSI = "http://www.w3.org/2001/XMLSchema-instance";
const b = XmlAny.namespace("urn:b");
const none = XmlAny.namespace("");
const lid = { namespace: "urn:b", local: "Lid", attributes: [], children: ["blue"] };

const failure = (run: () => unknown): XmlParseError => {
  try {
    run();
  } catch (e) {
    expect(e).toBeInstanceOf(XmlParseError);
    return e as XmlParseError;
  }
  throw new Error("Expected a parse error");
};

describe("constructors", () => {
  const box = (attributes: unknown[], children: unknown[]) => ({
    namespace: "urn:b",
    local: "Box",
    attributes,
    children,
  });
  const id = { namespace: "", local: "id", value: "1" };
  it.each([
    ["name only", XmlAny.element("{urn:b}Box"), box([], [])],
    ["a Name value", XmlAny.element(b.name("Box")), box([], [])],
    ["text", XmlAny.element("{urn:b}Box", "a"), box([], ["a"])],
    ["empty text", XmlAny.element("{urn:b}Box", ""), box([], [])],
    ["one element", XmlAny.element("{urn:b}Box", lid), box([], [lid])],
    ["an array", XmlAny.element("{urn:b}Box", ["a", lid, "b"]), box([], ["a", lid, "b"])],
    ["adjacent text", XmlAny.element("{urn:b}Box", ["a", "", "b", lid]), box([], ["ab", lid])],
    ["attributes", XmlAny.element("{urn:b}Box", { id: "1" }), box([id], [])],
    ["attributes and text", XmlAny.element("{urn:b}Box", { id: "1" }, "a"), box([id], ["a"])],
    ["attributes and an element", XmlAny.element("{urn:b}Box", { id: "1" }, lid), box([id], [lid])],
    ["attributes and an array", b("Box", { id: "1" }, [lid, "a"]), box([id], [lid, "a"])],
    [
      "namespaced attributes",
      b("Box", { "{urn:q}id": "1" }),
      box([{ namespace: "urn:q", local: "id", value: "1" }], []),
    ],
    [
      "attributes named like element fields",
      b("Box", { children: "1", attributes: "2" }),
      box(
        [
          { namespace: "", local: "children", value: "1" },
          { namespace: "", local: "attributes", value: "2" },
        ],
        [],
      ),
    ],
  ])("accept %s", (_, actual, expected) => {
    expect(actual).toEqual(expected);
    expect(Schema.is(XmlAny.Element)(actual)).toBe(true);
  });

  it("build elements without a namespace", () => {
    const plain = { namespace: "", local: "Box", attributes: [], children: ["a"] };
    expect(XmlAny.element("Box", "a")).toEqual(plain);
    expect(XmlAny.element("{}Box", "a")).toEqual(plain);
    expect(none("Box", "a")).toEqual(plain);
    expect(none.name("Box")).toEqual({ namespace: "", local: "Box" });
  });

  it.each(["", "a:b", "{urn:b}", "{urn:b", "1a", "a b", "a/><b"])("reject the name %j", (name) => {
    expect(() => XmlAny.element(name)).toThrow("Invalid XML name");
    expect(() => b(name)).toThrow("Invalid XML name");
    expect(() => b("Box", { [name]: "1" })).toThrow("Invalid XML name");
  });
  it("rejects a qualified name in a namespace factory", () => {
    expect(() => b("{urn:c}Box")).toThrow("Invalid XML name");
    expect(() => b.name("{urn:c}Box")).toThrow("Invalid XML name");
  });
});

describe("xml template", () => {
  it("equals the tree built with functions", () => {
    const [id, colour] = ["1", "blue"];
    const built = b("Box", { id }, [b("Lid", colour), b("Weight", "12")]);
    expect(
      XmlAny.xml`<Box xmlns="urn:b" id=${id}><Lid>${colour}</Lid><Weight>12</Weight></Box>`,
    ).toEqual(built);
    expect(
      XmlAny.xml`
        <k:Box xmlns:k="urn:b" id="${id}"><k:Lid>${colour}</k:Lid><k:Weight>12</k:Weight></k:Box>
      `,
    ).toEqual(built);
  });

  it("treats interpolated strings as text, whatever they contain", () => {
    const hostile = `</a><b x="1" y='2'>&amp; &custom; ]]> <!-- \r\n\t`;
    const element = XmlAny.xml`<a q=${hostile} r="[${hostile}]" s='${hostile}${"!"}'>${hostile}</a>`;
    expect(element).toEqual(
      XmlAny.element("a", { q: hostile, r: `[${hostile}]`, s: `${hostile}!` }, hostile),
    );
    expect(XmlAny.toString(XmlAny.xml`<a b=${`<&"'`}>${`<&"'`}</a>`)).toBe(
      '<a xmlns="" b="&lt;&amp;&quot;&apos;">&lt;&amp;&quot;&apos;</a>',
    );
  });

  it("interpolates namespaces, unquoted values at every tag end, and adjacent text", () => {
    const uri = "urn:b";
    expect(XmlAny.xml`<Box xmlns=${uri}><Lid>bl${"u"}${""}${"e"}</Lid></Box>`).toEqual(
      b("Box", lid),
    );
    expect(XmlAny.xml`<a x=${"1"}/>`).toEqual(XmlAny.element("a", { x: "1" }));
    expect(XmlAny.xml`<a x=${"1"} y=${"2"} ></a>`).toEqual(XmlAny.element("a", { x: "1", y: "2" }));
  });

  it("interpolates elements as children, keeping their own namespaces", () => {
    const loose = none("Loose", "x");
    const typed = XmlAny.xml`<k:T xmlns:k="urn:k" xmlns:i="${XSI}" i:type="k:Crate"/>`;
    expect(XmlAny.xml`<Box xmlns="urn:b">a${lid}${[loose, "b", typed]}c${[]}</Box>`).toEqual(
      b("Box", ["a", lid, loose, "b", typed, "c"]),
    );
  });

  it("reads backslashes and character references as XML does", () => {
    expect(XmlAny.xml`<a>C:\new\u&#96;</a>`).toEqual(XmlAny.element("a", "C:\\new\\u`"));
  });

  const x = "x";
  const only = "Interpolation is only allowed in text, child, and attribute value positions";
  it.each<[string, () => unknown, string]>([
    ["a tag name", () => XmlAny.xml`<${x}/>`, only],
    ["part of a tag name", () => XmlAny.xml`<a${x}/>`, only],
    ["a prefixed tag name", () => XmlAny.xml`<a:${x}/>`, only],
    ["a closing tag", () => XmlAny.xml`<x></${x}>`, only],
    ["an attribute name", () => XmlAny.xml`<a ${x}="1"/>`, only],
    ["part of an attribute name", () => XmlAny.xml`<a b${x}="1"/>`, only],
    ["text joined to an unquoted value", () => XmlAny.xml`<a b=${x}${x}/>`, only],
    ["a comment", () => XmlAny.xml`<a><!-- ${x} --></a>`, only],
    ["CDATA", () => XmlAny.xml`<a><![CDATA[${x}]]></a>`, only],
    ["a processing instruction", () => XmlAny.xml`<a><?p ${x}?></a>`, only],
    ["a character reference", () => XmlAny.xml`<a>&#${x};</a>`, only],
    ["the document itself", () => XmlAny.xml`${lid}`, only],
    ["text after the root", () => XmlAny.xml`<a/>${x}`, only],
    ["an element in an attribute", () => XmlAny.xml`<a b=${lid}/>`, "Only strings"],
    ["an element in a quoted attribute", () => XmlAny.xml`<a b="${lid}"/>`, "Only strings"],
    ["a number", () => XmlAny.xml`<a>${1 as unknown as string}</a>`, "Expected a string"],
    [
      "undefined before another value",
      () => XmlAny.xml`<a>${undefined as unknown as string}${x}</a>`,
      "Interpolated value 1: Expected a string",
    ],
    ["an invalid character", () => XmlAny.xml`<a>${x}${"\u0000"}</a>`, "Interpolated value 2"],
    [
      "an invalid element",
      () => XmlAny.xml`<a>${{ ...lid, local: "a b" }}</a>`,
      "Interpolated value 1: Invalid XML name",
    ],
  ])("rejects interpolating %s", (_, run, message) => {
    expect(failure(run).message).toContain(message);
  });

  it.each<[string, () => unknown, string]>([
    ["two roots", () => XmlAny.xml`<a/><b/>`, "after root element"],
    ["no root", () => XmlAny.xml` `, "Missing document element"],
    ["an undeclared prefix", () => XmlAny.xml`<k:a/>`, "Unbound namespace prefix: k"],
    ["mismatched tags", () => XmlAny.xml`<a></b>`, "mismatched closing tag"],
    ["an unquoted literal", () => XmlAny.xml`<a b=1/>`, "Expected quoted"],
    ["a DTD", () => XmlAny.xml`<!DOCTYPE a [<!ENTITY e "x">]><a/>`, "DTDs"],
    ["a custom entity", () => XmlAny.xml`<a>&e;</a>`, "Unsupported entity"],
  ])("rejects %s", (_, run, message) => {
    expect(failure(run).message).toContain(message);
  });

  it("locates errors", () => {
    expect(
      failure(
        () => XmlAny.xml`<a>${x}
  <${x}/></a>`,
      ).location,
    ).toMatchObject({ source: "XmlAny.xml", line: 2, column: 4 });
  });

  it("limits depth", () => {
    const deep = `${"<a>".repeat(200)}${"</a>".repeat(200)}`;
    const strings = Object.assign([deep], { raw: [deep] });
    expect(failure(() => XmlAny.xml(strings)).message).toContain("depth limit");
  });
});

describe("parse", () => {
  it("returns a Result, which Effect.fromResult lifts", async () => {
    const text = '<Box xmlns="urn:b"><Lid>blue</Lid></Box>';
    expect(XmlAny.parse(text)).toEqual(Result.succeed(b("Box", lid)));
    const program = Effect.gen(function* () {
      return yield* Effect.fromResult(XmlAny.parse(text));
    });
    expect(await Effect.runPromise(program)).toEqual(b("Box", lid));
  });
  it.each(["", "text", "<a/><b/>", "<k:a/>", "<!DOCTYPE a><a/>", "<a b=\u0000/>", "<a>\u0000</a>"])(
    "fails on %j without throwing",
    (text) => {
      const result = XmlAny.parse(text);
      expect(Result.isFailure(result) && result.failure).toBeInstanceOf(XmlParseError);
    },
  );
});

describe("readers", () => {
  const box = b("Box", { id: "1", "{urn:q}id": "2" }, [
    "a",
    none("Lid", "loose"),
    b("Lid", ["bl", b("Deep", "hidden"), "ue"]),
    b("Item", "1"),
    b("Empty"),
    b("Item", "2"),
  ]);
  it("match expanded names, taking a bare string to mean no namespace", () => {
    expect(XmlAny.child(box, "Lid")).toEqual(Option.some(none("Lid", "loose")));
    expect(XmlAny.text(box, "Lid")).toEqual(Option.some("loose"));
    expect(XmlAny.child(box, "Item")).toEqual(Option.none());
    for (const name of ["{urn:b}Item", b.name("Item")]) {
      expect(XmlAny.child(box, name)).toEqual(Option.some(b("Item", "1")));
      expect(XmlAny.children(box, name)).toEqual([b("Item", "1"), b("Item", "2")]);
    }
    expect(XmlAny.children(box, b.name("Deep"))).toEqual([]);
    expect(() => XmlAny.child(box, "b:Item")).toThrow("Invalid XML name");
  });
  it("read direct text, distinguishing empty from absent", () => {
    expect(XmlAny.text(box, b.name("Lid"))).toEqual(Option.some("blue"));
    expect(XmlAny.text(box, b.name("Empty"))).toEqual(Option.some(""));
    expect(XmlAny.text(box, b.name("Gone"))).toEqual(Option.none());
  });
  it("read attributes", () => {
    expect(XmlAny.attribute(box, "id")).toEqual(Option.some("1"));
    expect(XmlAny.attribute(box, "{urn:q}id")).toEqual(Option.some("2"));
    expect(XmlAny.attribute(box, b.name("id"))).toEqual(Option.none());
  });
});

describe("toString", () => {
  it("declares every prefix, and survives parsing", () => {
    const element = b("Box", { "{urn:q}id": "x" }, ["a", none("Lid", "<b>")]);
    const text =
      '<Box xmlns="urn:b" xmlns:n0="urn:q" n0:id="x">a<Lid xmlns="">&lt;b&gt;</Lid></Box>';
    expect(XmlAny.toString(element)).toBe(text);
    expect(XmlAny.parse(text)).toEqual(Result.succeed(element));
  });
});

it("has the documented types", () => {
  expectTypeOf(XmlAny.element("a")).toEqualTypeOf<XmlAny.Element>();
  expectTypeOf(XmlAny.element).parameter(0).toEqualTypeOf<string | XmlAny.Name>();
  expectTypeOf(b).toEqualTypeOf<XmlAny.Namespace>();
  expectTypeOf(b.name("a")).toEqualTypeOf<XmlAny.Name>();
  expectTypeOf(XmlAny.xml`<a/>`).toEqualTypeOf<XmlAny.Element>();
  expectTypeOf(XmlAny.parse).returns.toEqualTypeOf<Result.Result<XmlAny.Element, XmlParseError>>();
  expectTypeOf(XmlAny.child).returns.toEqualTypeOf<Option.Option<XmlAny.Element>>();
  expectTypeOf(XmlAny.children).returns.toEqualTypeOf<ReadonlyArray<XmlAny.Element>>();
  expectTypeOf(XmlAny.text).returns.toEqualTypeOf<Option.Option<string>>();
  expectTypeOf(XmlAny.attribute).returns.toEqualTypeOf<Option.Option<string>>();
  expectTypeOf(XmlAny.toString).toEqualTypeOf<(self: XmlAny.Element) => string>();
  expectTypeOf(XmlAny.Element.Type).toEqualTypeOf<XmlAny.Element>();
  // Rejected by the compiler; never run.
  const rejected = () => {
    // @ts-expect-error numbers have no single XML form
    b("Box", { id: 1 });
    // @ts-expect-error children come last
    b("Box", "text", { id: "1" });
    // @ts-expect-error numbers have no single XML form
    void XmlAny.xml`<a>${1}</a>`;
    // @ts-expect-error elements are immutable
    lidElement.local = "x";
  };
  const lidElement: XmlAny.Element = lid;
  expect(rejected).toBeTypeOf("function");
});
