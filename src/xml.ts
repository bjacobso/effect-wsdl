import { XmlParseError } from "./errors.js";
import type { Location, Name } from "./model/index.js";

export const XSD = "http://www.w3.org/2001/XMLSchema";
export const WSDL = "http://schemas.xmlsoap.org/wsdl/";
export const SOAP = "http://schemas.xmlsoap.org/wsdl/soap/";
export const SOAP12 = "http://schemas.xmlsoap.org/wsdl/soap12/";
export const ENV = "http://schemas.xmlsoap.org/soap/envelope/";
export const ENV12 = "http://www.w3.org/2003/05/soap-envelope";
export const XSI = "http://www.w3.org/2001/XMLSchema-instance";

export const XML_NS = "http://www.w3.org/XML/1998/namespace";
export const XMLNS_NS = "http://www.w3.org/2000/xmlns/";
const ROOT_NS: Readonly<Record<string, string>> = Object.freeze(
  Object.assign(Object.create(null) as Record<string, string>, { xml: XML_NS }),
);

// oxlint-disable-next-line eslint/no-control-regex -- XML 1.0 Char production explicitly permits tab, LF, and CR (CR already normalized to LF before check).
const INVALID_XML_CHAR_RE = /[^\u0009\u000A\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;
const ENC_NAME_RE = /^[A-Za-z][A-Za-z0-9._-]*$/;

export interface XmlNode extends Name {
  readonly attributes: readonly (Name & { readonly value: string })[];
  readonly namespaces: Readonly<Record<string, string>>;
  readonly children: XmlNode[];
  /** All character data directly inside this element, concatenated. */
  text: string;
  /** Child elements and nonempty text in document order. Adjacent text and CDATA are merged. */
  readonly content: (XmlNode | string)[];
  readonly location: Location;
}

function isXmlChar(cp: number): boolean {
  return (
    cp === 0x09 ||
    cp === 0x0a ||
    cp === 0x0d ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  );
}

function isNCNameStartChar(cp: number): boolean {
  if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a) || cp === 0x5f) return true;
  if (cp < 0x80) return false;
  return (
    (cp >= 0xc0 && cp <= 0xd6) ||
    (cp >= 0xd8 && cp <= 0xf6) ||
    (cp >= 0xf8 && cp <= 0x2ff) ||
    (cp >= 0x370 && cp <= 0x37d) ||
    (cp >= 0x37f && cp <= 0x1fff) ||
    cp === 0x200c ||
    cp === 0x200d ||
    (cp >= 0x2070 && cp <= 0x218f) ||
    (cp >= 0x2c00 && cp <= 0x2fef) ||
    (cp >= 0x3001 && cp <= 0xd7ff) ||
    (cp >= 0xf900 && cp <= 0xfdcf) ||
    (cp >= 0xfdf0 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0xeffff)
  );
}

function isNCNameChar(cp: number): boolean {
  if (
    (cp >= 0x41 && cp <= 0x5a) ||
    (cp >= 0x61 && cp <= 0x7a) ||
    (cp >= 0x30 && cp <= 0x39) ||
    cp === 0x5f ||
    cp === 0x2d ||
    cp === 0x2e
  ) {
    return true;
  }
  if (cp < 0x80) return false;
  return (
    cp === 0xb7 ||
    (cp >= 0x0300 && cp <= 0x036f) ||
    cp === 0x203f ||
    cp === 0x2040 ||
    isNCNameStartChar(cp)
  );
}

export function isNCName(value: string): boolean {
  let first = true;
  for (const char of value) {
    const cp = char.codePointAt(0)!;
    if (first ? !isNCNameStartChar(cp) : !isNCNameChar(cp)) return false;
    first = false;
  }
  return !first;
}

function appendText(node: XmlNode, text: string): void {
  if (!text) return;
  node.text += text;
  const last = node.content.length - 1;
  const previous = node.content[last];
  if (typeof previous === "string") node.content[last] = previous + text;
  else node.content.push(text);
}

function appendNode(parent: XmlNode, child: XmlNode | string): void {
  if (typeof child === "string") return appendText(parent, child);
  parent.children.push(child);
  parent.content.push(child);
}

interface RawAttribute {
  readonly rawName: string;
  readonly prefix: string;
  readonly local: string;
  readonly value: string;
  readonly line: number;
  readonly column: number;
}

/** Marks an interpolated value. XML forbids U+0000, so markup can never contain one itself. */
const SLOT = "\0";
type SlotValue = string | readonly (XmlNode | string)[];

class XmlParser {
  private readonly input: string;
  private readonly len: number;
  private readonly source: string;
  private readonly maxDepth: number;
  private pos = 0;
  private line = 1;
  private column = 1;

  private nextSlot = 0;

  constructor(
    xml: string,
    source: string,
    maxDepth: number,
    private readonly slots?: (index: number) => SlotValue,
  ) {
    let normalized = xml.startsWith("\uFEFF") ? xml.slice(1) : xml;
    if (normalized.includes("\r")) normalized = normalized.replace(/\r\n?/g, "\n");
    this.input = normalized;
    this.len = normalized.length;
    this.source = source;
    this.maxDepth = maxDepth;
  }

  private fail(message: string, line = this.line, column = this.column): never {
    if (this.slots && this.input[this.pos] === SLOT)
      this.raise("Interpolation is only allowed in text, child, and attribute value positions");
    this.raise(message, line, column);
  }

  private raise(message: string, line = this.line, column = this.column): never {
    throw new XmlParseError({ message, location: { source: this.source, line, column } });
  }

  /** Reads the interpolated value at the current position. */
  private takeSlot(): SlotValue {
    let value: SlotValue;
    try {
      value = this.slots!(this.nextSlot);
      for (const part of typeof value === "string" ? [value] : value)
        if (typeof part === "string" && INVALID_XML_CHAR_RE.test(part.replaceAll("\r", "")))
          throw new Error("Invalid XML character");
    } catch (e) {
      this.raise(`Interpolated value ${this.nextSlot + 1}: ${(e as Error).message}`);
    }
    this.nextSlot++;
    this.advance(1);
    return value;
  }

  /** Rejects slots in a construct whose content is skipped or taken literally. */
  private rejectSlots(end: number): void {
    const slot = this.slots ? this.input.slice(this.pos, end).indexOf(SLOT) : -1;
    if (slot !== -1) {
      this.advance(slot);
      this.fail("Misplaced interpolation");
    }
  }

  private advance(count: number): void {
    const end = this.pos + count;
    while (this.pos < end) {
      const code = this.input.charCodeAt(this.pos);
      if (code === 0x0a) {
        this.line++;
        this.column = 1;
        this.pos++;
      } else if (code >= 0xd800 && code <= 0xdbff && this.pos + 1 < end) {
        this.column++;
        this.pos += 2;
      } else {
        this.column++;
        this.pos++;
      }
    }
  }

  private advanceTo(target: number): void {
    this.advance(target - this.pos);
  }

  private skipSpaces(): boolean {
    const start = this.pos;
    while (this.pos < this.len) {
      const code = this.input.charCodeAt(this.pos);
      if (code === 0x0a) {
        this.line++;
        this.column = 1;
        this.pos++;
      } else if (code === 0x20 || code === 0x09) {
        this.column++;
        this.pos++;
      } else {
        break;
      }
    }
    return this.pos > start;
  }

  private validateInputChars(): void {
    const match = INVALID_XML_CHAR_RE.exec(
      this.slots ? this.input.replaceAll(SLOT, " ") : this.input,
    );
    if (!match) return;
    let line = 1;
    let column = 1;
    for (let i = 0; i < match.index;) {
      const code = this.input.charCodeAt(i);
      if (code === 0x0a) {
        line++;
        column = 1;
        i++;
      } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < match.index) {
        column++;
        i += 2;
      } else {
        column++;
        i++;
      }
    }
    this.fail("Invalid XML character", line, column);
  }

  private readNCName(): string {
    if (this.pos >= this.len) this.fail("Unexpected end of XML");
    const first = this.input.codePointAt(this.pos)!;
    if (!isNCNameStartChar(first)) this.fail("Invalid XML name");
    const start = this.pos;
    this.pos += first > 0xffff ? 2 : 1;
    this.column++;
    while (this.pos < this.len) {
      const cp = this.input.codePointAt(this.pos)!;
      if (!isNCNameChar(cp)) break;
      this.pos += cp > 0xffff ? 2 : 1;
      this.column++;
    }
    return this.input.slice(start, this.pos);
  }

  private readQName(): { rawName: string; prefix: string; local: string } {
    const first = this.readNCName();
    if (this.pos < this.len && this.input.charCodeAt(this.pos) === 0x3a) {
      this.pos++;
      this.column++;
      const local = this.readNCName();
      if (this.pos < this.len && this.input.charCodeAt(this.pos) === 0x3a) {
        this.fail("Invalid QName: multiple colons");
      }
      return { rawName: `${first}:${local}`, prefix: first, local };
    }
    return { rawName: first, prefix: "", local: first };
  }

  private parseXmlDecl(): void {
    // Called only when this.pos === 0 and input starts with "<?xml"
    const afterXml = this.input.codePointAt(5);
    if (afterXml !== 0x20 && afterXml !== 0x09 && afterXml !== 0x0a) {
      // Could be a PI like <?xml-stylesheet ...?> if next char is a valid NCNameChar
      if (afterXml !== undefined && isNCNameChar(afterXml)) {
        this.parsePI();
        return;
      }
      this.fail("Malformed XML declaration");
    }
    this.advance(5);
    this.skipSpaces();

    const readPseudoAttr = (expectedName: string): string => {
      if (!this.input.startsWith(expectedName, this.pos)) {
        this.fail(`Malformed XML declaration: expected ${expectedName}`);
      }
      this.advance(expectedName.length);
      this.skipSpaces();
      if (this.input.charCodeAt(this.pos) !== 0x3d) {
        this.fail("Malformed XML declaration: expected '='");
      }
      this.advance(1);
      this.skipSpaces();
      const quote = this.input.charCodeAt(this.pos);
      if (quote !== 0x22 && quote !== 0x27) {
        this.fail("Malformed XML declaration: expected quoted value");
      }
      this.advance(1);
      const valStart = this.pos;
      const closeIdx = this.input.indexOf(quote === 0x22 ? '"' : "'", this.pos);
      if (closeIdx === -1) this.fail("Unterminated XML declaration");
      const val = this.input.slice(valStart, closeIdx);
      this.advanceTo(closeIdx + 1);
      return val;
    };

    const version = readPseudoAttr("version");
    if (version !== "1.0") this.fail("Only XML 1.0 is supported");

    let hadSpace = this.skipSpaces();
    if (hadSpace && this.input.startsWith("encoding", this.pos)) {
      const encoding = readPseudoAttr("encoding");
      if (!ENC_NAME_RE.test(encoding)) this.fail("Invalid encoding name in XML declaration");
      if (!/^utf-?8$/i.test(encoding)) this.fail("Only UTF-8 XML is supported");
      hadSpace = this.skipSpaces();
    }

    if (hadSpace && this.input.startsWith("standalone", this.pos)) {
      const standalone = readPseudoAttr("standalone");
      if (standalone !== "yes" && standalone !== "no") {
        this.fail("Invalid standalone value in XML declaration");
      }
      this.skipSpaces();
    }

    if (!this.input.startsWith("?>", this.pos)) {
      this.fail("Malformed XML declaration");
    }
    this.advance(2);
  }

  private parseComment(): void {
    // Assumes "<!--" at this.pos
    this.advance(4);
    const closeIdx = this.input.indexOf("--", this.pos);
    if (closeIdx === -1) this.fail("Unterminated XML comment");
    this.rejectSlots(closeIdx);
    if (this.input.charCodeAt(closeIdx + 2) !== 0x3e) {
      this.advanceTo(closeIdx);
      this.fail("'--' is not permitted inside XML comments");
    }
    this.advanceTo(closeIdx + 3);
  }

  private parsePI(): void {
    // Assumes "<?" at this.pos
    const startLine = this.line;
    const startCol = this.column;
    this.advance(2);
    const target = this.readNCName();
    if (/^xml$/i.test(target)) {
      this.fail("Invalid processing instruction target 'xml'", startLine, startCol);
    }
    if (this.input.startsWith("?>", this.pos)) {
      this.advance(2);
      return;
    }
    if (!this.skipSpaces()) {
      this.fail("Malformed processing instruction");
    }
    const closeIdx = this.input.indexOf("?>", this.pos);
    if (closeIdx === -1) this.fail("Unterminated processing instruction");
    this.rejectSlots(closeIdx);
    this.advanceTo(closeIdx + 2);
  }

  private parseCData(): string {
    // Assumes "<![CDATA[" at this.pos
    this.advance(9);
    const start = this.pos;
    const closeIdx = this.input.indexOf("]]>", this.pos);
    if (closeIdx === -1) this.fail("Unterminated CDATA section");
    this.rejectSlots(closeIdx);
    const content = this.input.slice(start, closeIdx);
    this.advanceTo(closeIdx + 3);
    return content;
  }

  private readEntityRef(): string {
    // Assumes '&' at this.pos
    const startLine = this.line;
    const startCol = this.column;
    const semiIdx = this.input.indexOf(";", this.pos + 1);
    if (semiIdx === -1) this.fail("Unterminated entity reference", startLine, startCol);
    this.rejectSlots(semiIdx);
    const ref = this.input.slice(this.pos + 1, semiIdx);
    if (ref.length === 0) this.fail("Empty entity reference", startLine, startCol);

    if (ref.charCodeAt(0) === 0x23) {
      // Numeric character reference
      let cp = 0;
      if (ref.charCodeAt(1) === 0x78) {
        // Hexadecimal: &#x...;
        if (ref.length < 3)
          this.fail("Invalid hexadecimal character reference", startLine, startCol);
        for (let i = 2; i < ref.length; i++) {
          const c = ref.charCodeAt(i);
          let digit: number;
          if (c >= 0x30 && c <= 0x39) digit = c - 0x30;
          else if (c >= 0x41 && c <= 0x46) digit = c - 0x37;
          else if (c >= 0x61 && c <= 0x66) digit = c - 0x57;
          else this.fail("Invalid hexadecimal character reference", startLine, startCol);
          cp = cp * 16 + digit;
          if (cp > 0x10ffff) this.fail("Character reference out of range", startLine, startCol);
        }
      } else {
        // Decimal: &#...;
        if (ref.length < 2) this.fail("Invalid decimal character reference", startLine, startCol);
        for (let i = 1; i < ref.length; i++) {
          const c = ref.charCodeAt(i);
          if (c < 0x30 || c > 0x39) {
            this.fail("Invalid decimal character reference", startLine, startCol);
          }
          cp = cp * 10 + (c - 0x30);
          if (cp > 0x10ffff) this.fail("Character reference out of range", startLine, startCol);
        }
      }
      if (!isXmlChar(cp)) {
        this.fail("Disallowed XML character reference", startLine, startCol);
      }
      this.advanceTo(semiIdx + 1);
      return String.fromCodePoint(cp);
    }

    let decoded: string;
    switch (ref) {
      case "lt":
        decoded = "<";
        break;
      case "gt":
        decoded = ">";
        break;
      case "amp":
        decoded = "&";
        break;
      case "quot":
        decoded = '"';
        break;
      case "apos":
        decoded = "'";
        break;
      default:
        this.fail(`Unsupported entity reference: &${ref};`, startLine, startCol);
    }
    this.advanceTo(semiIdx + 1);
    return decoded;
  }

  private takeAttributeSlot(): string {
    const value = this.takeSlot();
    if (typeof value !== "string") this.raise("Only strings can be interpolated in attributes");
    return value;
  }

  private readAttributeValue(): string {
    const quote = this.input.charCodeAt(this.pos);
    // In a template, `name=${value}` needs no quotes.
    if (this.slots && this.input[this.pos] === SLOT) return this.takeAttributeSlot();
    if (quote !== 0x22 && quote !== 0x27) this.fail("Expected quoted attribute value");
    this.advance(1);
    let out = "";
    let chunkStart = this.pos;

    while (this.pos < this.len) {
      const code = this.input.charCodeAt(this.pos);
      if (code === quote) {
        if (this.pos > chunkStart) out += this.input.slice(chunkStart, this.pos);
        this.advance(1);
        return out;
      }
      if (code === 0x3c) {
        this.fail("'<' is not allowed in attribute values");
      }
      if (code === 0) {
        out += this.input.slice(chunkStart, this.pos) + this.takeAttributeSlot();
        chunkStart = this.pos;
        continue;
      }
      if (code === 0x26) {
        if (this.pos > chunkStart) out += this.input.slice(chunkStart, this.pos);
        out += this.readEntityRef();
        chunkStart = this.pos;
        continue;
      }
      if (code === 0x09 || code === 0x0a) {
        // XML 1.0 §3.3.3: literal whitespace characters normalize to space
        if (this.pos > chunkStart) out += this.input.slice(chunkStart, this.pos);
        out += " ";
        this.advance(1);
        chunkStart = this.pos;
        continue;
      }
      if (code >= 0xd800 && code <= 0xdbff) {
        this.pos += 2;
        this.column++;
      } else {
        this.pos++;
        this.column++;
      }
    }
    this.fail("Unterminated attribute value");
  }

  private readText(): string {
    let out = "";
    let chunkStart = this.pos;

    while (this.pos < this.len) {
      const code = this.input.charCodeAt(this.pos);
      if (code === 0x3c || code === 0) break;
      if (code === 0x26) {
        if (this.pos > chunkStart) out += this.input.slice(chunkStart, this.pos);
        out += this.readEntityRef();
        chunkStart = this.pos;
        continue;
      }
      if (
        code === 0x5d &&
        this.input.charCodeAt(this.pos + 1) === 0x5d &&
        this.input.charCodeAt(this.pos + 2) === 0x3e
      ) {
        this.fail("']]>' is not allowed in character data");
      }
      if (code === 0x0a) {
        this.line++;
        this.column = 1;
        this.pos++;
      } else if (code >= 0xd800 && code <= 0xdbff) {
        this.pos += 2;
        this.column++;
      } else {
        this.pos++;
        this.column++;
      }
    }
    if (this.pos > chunkStart) out += this.input.slice(chunkStart, this.pos);
    return out;
  }

  private parseMisc(allowDoctypeError: boolean): void {
    while (this.pos < this.len) {
      this.skipSpaces();
      if (this.pos >= this.len) return;
      if (this.input.charCodeAt(this.pos) !== 0x3c) {
        this.fail("Unexpected text outside root element");
      }
      if (this.input.startsWith("<!--", this.pos)) {
        this.parseComment();
      } else if (this.input.startsWith("<?", this.pos)) {
        this.parsePI();
      } else if (
        allowDoctypeError &&
        (this.input.startsWith("<!DOCTYPE", this.pos) ||
          this.input.startsWith("<!ENTITY", this.pos))
      ) {
        this.fail("DTDs and entity declarations are forbidden");
      } else {
        return;
      }
    }
  }

  parse(): XmlNode {
    this.validateInputChars();

    if (this.input.startsWith("<?xml", this.pos)) {
      this.parseXmlDecl();
    }

    this.parseMisc(true);
    if (this.pos >= this.len) this.fail("Missing document element");

    const stack: { node: XmlNode; rawName: string }[] = [];
    let root: XmlNode | undefined;

    while (this.pos < this.len) {
      if (stack.length === 0) {
        if (root) {
          this.parseMisc(true);
          if (this.pos < this.len) {
            this.fail("Unexpected content after root element");
          }
          break;
        }
        // Parse root start tag
        if (this.input.charCodeAt(this.pos) !== 0x3c) {
          this.fail("Expected root element");
        }
        const next = this.input.charCodeAt(this.pos + 1);
        if (next === 0x2f) this.fail("Unexpected closing tag");
        if (next === 0x21) {
          if (
            this.input.startsWith("<!DOCTYPE", this.pos) ||
            this.input.startsWith("<!ENTITY", this.pos)
          ) {
            this.fail("DTDs and entity declarations are forbidden");
          }
          this.fail("Unexpected markup outside root element");
        }
        const opened = this.parseStartTag(ROOT_NS, stack.length);
        root = opened.node;
        if (!opened.selfClosing) {
          stack.push({ node: opened.node, rawName: opened.rawName });
        }
        continue;
      }

      const current = stack[stack.length - 1]!;
      const code = this.input.charCodeAt(this.pos);
      if (code === 0) {
        const value = this.takeSlot();
        for (const part of typeof value === "string" ? [value] : value)
          appendNode(current.node, part);
        continue;
      }
      if (code !== 0x3c) {
        appendText(current.node, this.readText());
        continue;
      }

      if (this.input.startsWith("</", this.pos)) {
        this.parseEndTag(current.rawName);
        stack.pop();
      } else if (this.input.startsWith("<!--", this.pos)) {
        this.parseComment();
      } else if (this.input.startsWith("<![CDATA[", this.pos)) {
        appendText(current.node, this.parseCData());
      } else if (this.input.startsWith("<?", this.pos)) {
        this.parsePI();
      } else if (this.input.startsWith("<!", this.pos)) {
        if (
          this.input.startsWith("<!DOCTYPE", this.pos) ||
          this.input.startsWith("<!ENTITY", this.pos)
        ) {
          this.fail("DTDs and entity declarations are forbidden");
        }
        this.fail("Unexpected markup declaration");
      } else {
        const opened = this.parseStartTag(current.node.namespaces, stack.length);
        appendNode(current.node, opened.node);
        if (!opened.selfClosing) {
          stack.push({ node: opened.node, rawName: opened.rawName });
        }
      }
    }

    if (stack.length > 0) {
      this.fail(`Unclosed element: <${stack[stack.length - 1]!.rawName}>`);
    }
    if (!root) this.fail("Missing document element");
    return root;
  }

  private parseStartTag(
    parentNs: Readonly<Record<string, string>>,
    depth: number,
  ): { node: XmlNode; rawName: string; selfClosing: boolean } {
    const tagLine = this.line;
    const tagCol = this.column;
    if (depth >= this.maxDepth) {
      this.fail("XML depth limit exceeded", tagLine, tagCol);
    }

    this.advance(1); // '<'
    const tag = this.readQName();

    const rawAttrs: RawAttribute[] = [];
    const seenRawAttrs = new Set<string>();
    let selfClosing = false;

    while (true) {
      const hadSpace = this.skipSpaces();
      if (this.pos >= this.len) this.fail("Unterminated start tag");
      const code = this.input.charCodeAt(this.pos);
      if (code === 0x3e) {
        this.advance(1);
        break;
      }
      if (code === 0x2f && this.input.charCodeAt(this.pos + 1) === 0x3e) {
        this.advance(2);
        selfClosing = true;
        break;
      }
      if (!hadSpace) {
        this.fail("Whitespace required between attributes");
      }
      const attrLine = this.line;
      const attrCol = this.column;
      const attrName = this.readQName();
      if (seenRawAttrs.has(attrName.rawName)) {
        this.fail(`Duplicate attribute: ${attrName.rawName}`, attrLine, attrCol);
      }
      seenRawAttrs.add(attrName.rawName);

      this.skipSpaces();
      if (this.input.charCodeAt(this.pos) !== 0x3d) {
        this.fail("Expected '=' after attribute name");
      }
      this.advance(1);
      this.skipSpaces();
      const value = this.readAttributeValue();
      rawAttrs.push({
        rawName: attrName.rawName,
        prefix: attrName.prefix,
        local: attrName.local,
        value,
        line: attrLine,
        column: attrCol,
      });
    }

    // First pass: resolve namespace declarations
    let nsMap: Record<string, string> | undefined;
    const ensureNsMap = (): Record<string, string> => {
      if (!nsMap) {
        nsMap = Object.assign(Object.create(null) as Record<string, string>, parentNs);
      }
      return nsMap;
    };
    for (const a of rawAttrs) {
      if (a.prefix === "" && a.local === "xmlns") {
        if (a.value === XML_NS || a.value === XMLNS_NS) {
          this.fail(
            `Reserved namespace URI cannot be bound to default namespace`,
            a.line,
            a.column,
          );
        }
        ensureNsMap()[""] = a.value;
      } else if (a.prefix === "xmlns") {
        if (a.local === "xmlns") {
          this.fail("Prefix 'xmlns' cannot be declared", a.line, a.column);
        }
        if (a.value === "") {
          this.fail(`Namespace prefix '${a.local}' cannot be unbound in XML 1.0`, a.line, a.column);
        }
        if (a.local === "xml") {
          if (a.value !== XML_NS) {
            this.fail("Prefix 'xml' can only be bound to its reserved URI", a.line, a.column);
          }
        } else if (a.value === XML_NS || a.value === XMLNS_NS) {
          this.fail(
            `Reserved namespace URI cannot be bound to prefix '${a.local}'`,
            a.line,
            a.column,
          );
        }
        ensureNsMap()[a.local] = a.value;
      }
    }

    const namespaces: Readonly<Record<string, string>> = nsMap ?? parentNs;

    // Resolve element namespace
    let elementNs: string;
    if (tag.prefix !== "") {
      if (tag.prefix === "xmlns") {
        this.fail("Element name cannot use 'xmlns' prefix", tagLine, tagCol);
      }
      if (!Object.hasOwn(namespaces, tag.prefix)) {
        this.fail(`Unbound namespace prefix: ${tag.prefix}`, tagLine, tagCol);
      }
      elementNs = namespaces[tag.prefix]!;
    } else {
      elementNs = Object.hasOwn(namespaces, "") ? namespaces[""]! : "";
    }

    // Second pass: resolve regular attributes and check expanded-name uniqueness
    const attributes: (Name & { readonly value: string })[] = [];
    const seenExpanded = new Set<string>();
    for (const a of rawAttrs) {
      if ((a.prefix === "" && a.local === "xmlns") || a.prefix === "xmlns") continue;
      let attrNs = "";
      if (a.prefix !== "") {
        if (!Object.hasOwn(namespaces, a.prefix)) {
          this.fail(`Unbound namespace prefix: ${a.prefix}`, a.line, a.column);
        }
        attrNs = namespaces[a.prefix]!;
      }
      const key = `${attrNs}\0${a.local}`;
      if (seenExpanded.has(key)) {
        this.fail(`Duplicate expanded attribute: {${attrNs}}${a.local}`, a.line, a.column);
      }
      seenExpanded.add(key);
      attributes.push({ namespace: attrNs, local: a.local, value: a.value });
    }

    return {
      node: {
        namespace: elementNs,
        local: tag.local,
        attributes,
        namespaces,
        children: [],
        text: "",
        content: [],
        location: { source: this.source, line: tagLine, column: tagCol },
      },
      rawName: tag.rawName,
      selfClosing,
    };
  }

  private parseEndTag(expectedRawName: string): void {
    const endLine = this.line;
    const endCol = this.column;
    this.advance(2); // "</"
    const tag = this.readQName();
    this.skipSpaces();
    if (this.pos >= this.len || this.input.charCodeAt(this.pos) !== 0x3e) {
      this.fail("Expected '>' in closing tag");
    }
    this.advance(1);
    if (tag.rawName !== expectedRawName) {
      this.fail(
        `Malformed XML: mismatched closing tag: expected </${expectedRawName}>, found </${tag.rawName}>`,
        endLine,
        endCol,
      );
    }
  }
}

export function parseXml(xml: string, source = "<xml>", maxDepth = 128): XmlNode {
  return new XmlParser(xml, source, maxDepth).parse();
}

/**
 * Parses markup with a value between each pair of parts. Values are inserted into the tree, never
 * parsed. `values` may throw to reject one, which is reported at its location.
 */
export function parseXmlTemplate(
  parts: readonly string[],
  values: (index: number) => SlotValue,
  source: string,
): XmlNode {
  if (parts.some((p) => p.includes(SLOT)))
    throw new XmlParseError({
      message: "Invalid XML character",
      location: { source, line: 1, column: 1 },
    });
  return new XmlParser(parts.join(SLOT), source, 128, values).parse();
}

export const attr = (node: XmlNode, local: string, namespace = ""): string | undefined =>
  node.attributes.find((a) => a.local === local && a.namespace === namespace)?.value;

export const children = (node: XmlNode, namespace: string, local: string): XmlNode[] =>
  node.children.filter((c) => c.namespace === namespace && c.local === local);

export function qname(node: XmlNode, value: string): Name {
  const match = /^(?:([^\s:]+):)?([^\s:]+)$/.exec(value);
  if (!match) throw new XmlParseError({ message: "Invalid QName", location: node.location });
  const prefix = match[1] ?? "";
  const namespace = Object.hasOwn(node.namespaces, prefix) ? node.namespaces[prefix] : undefined;
  if (prefix && namespace === undefined)
    throw new XmlParseError({
      message: `Unbound namespace prefix: ${prefix}`,
      location: node.location,
    });
  return { namespace: namespace ?? "", local: match[2]! };
}

export function escapeXml(value: string): string {
  // oxlint-disable-next-line eslint/no-control-regex -- XML 1.0 explicitly permits tab, LF and CR.
  if (/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.test(value))
    throw new Error("Invalid XML character");
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;")
    .replaceAll("\r", "&#13;");
}

/** Escapes an attribute value, protecting tab and LF from attribute-value normalization. */
export const escapeXmlAttribute = (value: string): string =>
  escapeXml(value).replaceAll("\n", "&#10;").replaceAll("\t", "&#9;");
