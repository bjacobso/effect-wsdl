import { describe, expect, it } from "vitest";
import { XmlParseError } from "../src/errors.js";
import {
  attr,
  children,
  ENV,
  ENV12,
  escapeXml,
  parseXml,
  qname,
  SOAP,
  SOAP12,
  WSDL,
  XSD,
  XSI,
} from "../src/xml.js";

function expectParseError(xml: string, pattern?: RegExp | string, source = "test.xml") {
  let caught: unknown;
  try {
    parseXml(xml, source);
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(XmlParseError);
  const error = caught as XmlParseError;
  expect(error._tag).toBe("XmlParseError");
  expect(error.location.source).toBe(source);
  expect(error.location.line).toBeGreaterThanOrEqual(1);
  expect(error.location.column).toBeGreaterThanOrEqual(1);
  if (pattern) {
    if (typeof pattern === "string") expect(error.message).toContain(pattern);
    else expect(error.message).toMatch(pattern);
  }
  return error;
}

describe("zero-dependency XML 1.0 + Namespaces 1.0 parser", () => {
  describe("public constants and helpers", () => {
    it("preserves all namespace constants and helper exports", () => {
      expect(XSD).toBe("http://www.w3.org/2001/XMLSchema");
      expect(WSDL).toBe("http://schemas.xmlsoap.org/wsdl/");
      expect(SOAP).toBe("http://schemas.xmlsoap.org/wsdl/soap/");
      expect(SOAP12).toBe("http://schemas.xmlsoap.org/wsdl/soap12/");
      expect(ENV).toBe("http://schemas.xmlsoap.org/soap/envelope/");
      expect(ENV12).toBe("http://www.w3.org/2003/05/soap-envelope");
      expect(XSI).toBe("http://www.w3.org/2001/XMLSchema-instance");

      const root = parseXml(
        '<root xmlns="urn:def" xmlns:p="urn:p" id="1" p:id="2"><child/><p:child/></root>',
      );
      expect(attr(root, "id")).toBe("1");
      expect(attr(root, "id", "urn:p")).toBe("2");
      expect(attr(root, "missing")).toBeUndefined();
      expect(children(root, "urn:def", "child")).toHaveLength(1);
      expect(children(root, "urn:p", "child")).toHaveLength(1);
      expect(qname(root, "p:Thing")).toEqual({ namespace: "urn:p", local: "Thing" });
      expect(qname(root, "Thing")).toEqual({ namespace: "urn:def", local: "Thing" });
      expect(qname(root, "xml:lang")).toEqual({
        namespace: "http://www.w3.org/XML/1998/namespace",
        local: "lang",
      });
      expect(escapeXml(`<a & "b" 'c'\r>`)).toBe("&lt;a &amp; &quot;b&quot; &apos;c&apos;&#13;&gt;");
      expect(() => escapeXml("bad\u0000char")).toThrow("Invalid XML character");
    });
  });

  describe("security: XXE, DTD, entity expansion, depth bombs, prototype safety", () => {
    it("rejects DTDs, XXE, and entity declarations", () => {
      for (const xml of [
        '<!DOCTYPE root [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><root>&xxe;</root>',
        '<!DOCTYPE root SYSTEM "http://evil.test/dtd"><root/>',
        '<!DOCTYPE root PUBLIC "-//Evil//DTD" "http://evil.test/dtd"><root/>',
        '<!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;">]><lolz>&lol2;</lolz>',
        '<?xml version="1.0"?><!DOCTYPE a><a/>',
        '<!ENTITY x "y"><a/>',
        '<a><!ENTITY x "y"/></a>',
        "<a><!DOCTYPE b></a>",
      ]) {
        expectParseError(xml, /DTDs and entity declarations are forbidden/);
      }
    });

    it("rejects custom and malformed entity references", () => {
      for (const xml of [
        "<a>&unknown;</a>",
        "<a>&nbsp;</a>",
        "<a>&xxe;</a>",
        '<a x="&custom;"/>',
        "<a>&;</a>",
        "<a>&amp</a>",
        "<a>a & b</a>",
        '<a x="a & b"/>',
      ]) {
        expectParseError(xml);
      }
    });

    it("enforces maxDepth iteratively without stack overflow", () => {
      const deep = `${"<a>".repeat(5000)}${"</a>".repeat(5000)}`;
      expect(() => parseXml(deep, "bomb.xml")).toThrow(XmlParseError);
      expect(() => parseXml(deep, "bomb.xml")).toThrow("depth");

      expect(() => parseXml("<a><b><c/></b></a>", "test.xml", 2)).toThrow("depth");
      expect(parseXml("<a><b/></a>", "test.xml", 2).children[0]?.local).toBe("b");
      expect(() => parseXml("<a/>", "test.xml", 0)).toThrow("depth");
    });

    it("is immune to prototype pollution via namespace prefixes", () => {
      const node = parseXml(
        '<__proto__:a xmlns:__proto__="urn:proto" xmlns:constructor="urn:ctor" constructor:k="v"/>',
      );
      expect(node.namespace).toBe("urn:proto");
      expect(node.local).toBe("a");
      expect(attr(node, "k", "urn:ctor")).toBe("v");
      expect(({} as Record<string, unknown>).k).toBeUndefined();

      const plain = parseXml("<a/>");
      expectParseError("<toString:a/>", "Unbound namespace prefix");
      expect(() => qname(plain, "toString:foo")).toThrow("Unbound namespace prefix");
      expect(() => qname(plain, "constructor:foo")).toThrow("Unbound namespace prefix");
    });
  });

  describe("XML declaration and BOM", () => {
    it("accepts valid XML 1.0 declarations and optional UTF-8 BOM", () => {
      expect(parseXml('<?xml version="1.0"?><a/>').local).toBe("a");
      expect(parseXml("<?xml version='1.0' encoding='utf-8' standalone='yes'?><a/>").local).toBe(
        "a",
      );
      expect(
        parseXml('<?xml version = "1.0" encoding = "UTF-8" standalone = "no" ?><a/>').local,
      ).toBe("a");
      expect(parseXml('<?xml version="1.0" encoding="utf8"?><a/>').local).toBe("a");
      expect(parseXml('\uFEFF<?xml version="1.0" encoding="UTF-8"?><a/>').local).toBe("a");
      expect(parseXml("\uFEFF<a/>").local).toBe("a");
      expect(parseXml('<?xml-stylesheet type="text/xsl" href="style.xsl"?><a/>').local).toBe("a");
    });

    it("rejects XML 1.1, non-UTF-8 encodings, misplaced, and malformed declarations", () => {
      expectParseError('<?xml version="1.1"?><a/>', "Only XML 1.0 is supported");
      expectParseError('<?xml version="2.0"?><a/>', "Only XML 1.0 is supported");
      expectParseError('<?xml version="1.0" encoding="ISO-8859-1"?><a/>', "Only UTF-8");
      expectParseError('<?xml version="1.0" encoding="UTF-16"?><a/>', "Only UTF-8");
      expectParseError('<?xml version="1.0" encoding="ASCII"?><a/>', "Only UTF-8");
      expectParseError('<?xml version="1.0" encoding="123"?><a/>');
      expectParseError('<?xml version="1.0" standalone="maybe"?><a/>');
      expectParseError(' <?xml version="1.0"?><a/>');
      expectParseError('<!-- c --><?xml version="1.0"?><a/>');
      expectParseError('<a><?xml version="1.0"?></a>');
      expectParseError('<a/><?xml version="1.0"?>');
      expectParseError('<?XML version="1.0"?><a/>');
      expectParseError('<?Xml version="1.0"?><a/>');
      expectParseError('<?xml encoding="UTF-8" version="1.0"?><a/>');
      expectParseError('<?xml version="1.0"encoding="UTF-8"?><a/>');
      expectParseError('<?xml version="1.0" encoding="UTF-8"standalone="yes"?><a/>');
      expectParseError('<?xml version="1.0" extra="1"?><a/>');
      expectParseError("<?xml?><a/>");
      expectParseError('<?xml version="1.0"');
    });
  });

  describe("comments, processing instructions, and CDATA", () => {
    it("handles comments, PIs, and CDATA sections", () => {
      const node = parseXml(
        '<!-- lead --><?pi-one data?><root><!-- mid -->hello<![CDATA[ <world> & "x" ] ]>]]><?pi-two?>!</root><!-- trail --><?pi-three?>',
      );
      expect(node.local).toBe("root");
      expect(node.text).toBe('hello <world> & "x" ] ]>!');
    });

    it("rejects malformed comments, PIs, and CDATA", () => {
      for (const xml of [
        "<!-- a -- b --><a/>",
        "<!-- a ---><a/>",
        "<!---><a/>",
        "<!-- unclosed",
        "<a><!-- unclosed</a>",
        "<?pi:colon data?><a/>",
        "<?pi!data?><a/>",
        "<?pi unclosed",
        "<![CDATA[outside]]><a/>",
        "<a/><![CDATA[outside]]>",
        "<a><![CDATA[unclosed",
        "<a>foo]]>bar</a>",
      ]) {
        expectParseError(xml);
      }
    });
  });

  describe("entities, numeric character references, and Unicode validation", () => {
    it("decodes predefined entities, valid numeric char refs, and astral Unicode", () => {
      const node = parseXml(
        '<root a="&lt;&gt;&amp;&quot;&apos;&#65;&#x42;&#x1F600;">&lt;&gt;&amp;&quot;&apos;&#65;&#x42;&#x1F600;😀</root>',
      );
      expect(attr(node, "a")).toBe(`<>&"'AB😀`);
      expect(node.text).toBe(`<>&"'AB😀😀`);

      const astralName = parseXml("<\u{10000} \u{10001}='ok'/>");
      expect(astralName.local).toBe("\u{10000}");
      expect(attr(astralName, "\u{10001}")).toBe("ok");
    });

    it("rejects disallowed control chars, surrogates, non-characters, and bad char refs", () => {
      for (const xml of [
        "<a>&#0;</a>",
        "<a>&#x0;</a>",
        "<a>&#1;</a>",
        "<a>&#8;</a>",
        "<a>&#11;</a>",
        "<a>&#12;</a>",
        "<a>&#14;</a>",
        "<a>&#31;</a>",
        "<a>&#xD800;</a>",
        "<a>&#xDBFF;</a>",
        "<a>&#xDC00;</a>",
        "<a>&#xDFFF;</a>",
        "<a>&#xFFFE;</a>",
        "<a>&#xFFFF;</a>",
        "<a>&#x110000;</a>",
        "<a>&#99999999999999999999999999;</a>",
        "<a>&#X41;</a>",
        "<a>&#;</a>",
        "<a>&#x;</a>",
        "<a>&#12a;</a>",
        "<a>&#x1g;</a>",
        "<a>\u0000</a>",
        "<a>\u0008</a>",
        "<a>\u000B</a>",
        "<a>\u000C</a>",
        "<a>\u001F</a>",
        "<a>\uD800</a>",
        "<a>\uDC00</a>",
        "<a>\uFFFE</a>",
        "<a>\uFFFF</a>",
        "<!-- \u0000 --><a/>",
        "<a><![CDATA[\u0000]]></a>",
      ]) {
        expectParseError(xml);
      }
    });
  });

  describe("Namespaces 1.0 conformance", () => {
    it("resolves default namespaces, reset, prefix scoping, and forward attribute declarations", () => {
      const root = parseXml(
        '<a xmlns="urn:a" xmlns:p="urn:p" k="unprefixed" p:k="prefixed"><b xmlns=""><c/></b><p:d q:x="1" xmlns:q="urn:q" xml:lang="en"/></a>',
      );
      expect(root.namespace).toBe("urn:a");
      expect(root.attributes).toEqual([
        { namespace: "", local: "k", value: "unprefixed" },
        { namespace: "urn:p", local: "k", value: "prefixed" },
      ]);
      const b = root.children[0]!;
      expect(b.namespace).toBe("");
      expect(b.children[0]!.namespace).toBe("");

      const d = root.children[1]!;
      expect(d.namespace).toBe("urn:p");
      expect(attr(d, "x", "urn:q")).toBe("1");
      expect(attr(d, "lang", "http://www.w3.org/XML/1998/namespace")).toBe("en");

      const explicitXml = parseXml(
        '<a xmlns:xml="http://www.w3.org/XML/1998/namespace" xml:space="preserve"/>',
      );
      expect(attr(explicitXml, "space", "http://www.w3.org/XML/1998/namespace")).toBe("preserve");
    });

    it("rejects unbound prefixes, illegal bindings, and duplicate attributes", () => {
      for (const xml of [
        "<p:a/>",
        '<a p:k="1"/>',
        '<a xmlns:p=""/>',
        '<a xmlns:xmlns="urn:x"/>',
        '<a xmlns:xml="urn:wrong"/>',
        '<a xmlns:p="http://www.w3.org/XML/1998/namespace"/>',
        '<a xmlns:p="http://www.w3.org/2000/xmlns/"/>',
        '<a xmlns="http://www.w3.org/XML/1998/namespace"/>',
        '<a xmlns="http://www.w3.org/2000/xmlns/"/>',
        "<xmlns:a/>",
        '<a x="1" x="2"/>',
        '<a xmlns:p="urn:1" xmlns:p="urn:2"/>',
        '<a xmlns:p="urn:same" xmlns:q="urn:same" p:k="1" q:k="2"/>',
        '<a:b xmlns:a="urn:1" xmlns:b="urn:1"></b:b>',
      ]) {
        expectParseError(xml);
      }
    });

    it("allows same attribute local name in distinct namespaces", () => {
      const node = parseXml('<a xmlns:p="urn:1" xmlns:q="urn:2" k="0" p:k="1" q:k="2"/>');
      expect(node.attributes).toEqual([
        { namespace: "", local: "k", value: "0" },
        { namespace: "urn:1", local: "k", value: "1" },
        { namespace: "urn:2", local: "k", value: "2" },
      ]);
    });
  });

  describe("attribute normalization, line normalization, and location accuracy", () => {
    it("normalizes CRLF/CR in text and CDATA, and whitespace in attribute values", () => {
      const node = parseXml(
        '<root a="one\ttwo\nthree\r\nfour\rfive&#9;&#10;&#13;">line1\r\nline2\rline3<![CDATA[\r\nline4\r]]></root>',
      );
      expect(attr(node, "a")).toBe("one two three four five\t\n\r");
      expect(node.text).toBe("line1\nline2\nline3\nline4\n");
    });

    it("tracks accurate 1-based line and column across LF, CRLF, CR, and BOM", () => {
      const doc = '\uFEFF<?xml version="1.0"?>\r\n<root>\r  <child/>\n    <leaf/>\r\n</root>';
      const root = parseXml(doc, "loc.xml");
      expect(root.location).toEqual({ source: "loc.xml", line: 2, column: 1 });
      expect(root.children[0]!.location).toEqual({ source: "loc.xml", line: 3, column: 3 });
      expect(root.children[1]!.location).toEqual({ source: "loc.xml", line: 4, column: 5 });

      const err = expectParseError(
        "<root>\r\n  <bad></wrong>\r\n</root>",
        /Malformed XML: mismatched/i,
        "err.xml",
      );
      expect(err.location).toEqual({ source: "err.xml", line: 2, column: 8 });
    });
  });

  describe("structural well-formedness", () => {
    it("rejects empty, multiple roots, trailing content, mismatched/unclosed tags, and invalid names", () => {
      for (const xml of [
        "",
        "   \n\t  ",
        "<a/><b/>",
        "<a/>trailing",
        "leading<a/>",
        "<a><b></a></b>",
        "<a>",
        "</a>",
        "<a",
        '<a x="1"y="2"/>',
        '<a x="a<b"/>',
        '<a x="unclosed/>',
        "<a x/>",
        "<1a/>",
        "<-a/>",
        "<.a/>",
        "<:a/>",
        "<a:/>",
        "<a:b:c/>",
        "<a></a",
        "<a></a extra>",
      ]) {
        expectParseError(xml);
      }
    });
  });
});
