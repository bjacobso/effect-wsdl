import { Schema } from "effect";
import { expanded, type Wildcard } from "../model/index.js";
import {
  escapeXmlAttribute,
  escapeXml,
  isNCName,
  XML_NS,
  XMLNS_NS,
  type XmlNode,
  XSI,
} from "../xml.js";

/** An attribute of an {@link XmlElement}. `namespace` is `""` for an unprefixed attribute. */
export interface XmlAttribute {
  readonly namespace: string;
  readonly local: string;
  readonly value: string;
}
/** A namespace prefix that an attribute value or text refers to. `""` is the default namespace. */
export interface XmlPrefix {
  readonly prefix: string;
  readonly namespace: string;
}
/**
 * An element of unknown type: the content of an `xs:any` wildcard. Names are expanded, so
 * `namespace` is `""` for no namespace. `children` holds elements and text in document order.
 */
export interface XmlElement {
  readonly namespace: string;
  readonly local: string;
  readonly attributes: ReadonlyArray<XmlAttribute>;
  readonly children: ReadonlyArray<XmlElement | string>;
  /**
   * Bindings needed by prefixes inside values, such as `xsi:type="p:Order"`. Element and
   * attribute names never need an entry; their prefixes are chosen when encoding.
   */
  readonly prefixes?: ReadonlyArray<XmlPrefix>;
}

const strict = <F extends Schema.Struct.Fields>(
  fields: F,
): Schema.Codec<Schema.Struct<F>["Type"]> => {
  const keys = new Set(Object.keys(fields));
  const excessKey = Schema.String.check(Schema.makeFilter((k) => !keys.has(k)));
  return Schema.make<Schema.Codec<Schema.Struct<F>["Type"]>>(
    Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(excessKey, Schema.Never)]).ast,
  );
};

/** Structure of an {@link XmlElement}. Names and prefixes are also validated when encoding. */
export const XmlElement: Schema.Codec<XmlElement> = Schema.suspend((): Schema.Codec<XmlElement> =>
  strict({
    namespace: Schema.String,
    local: Schema.String,
    attributes: Schema.Array(
      strict({ namespace: Schema.String, local: Schema.String, value: Schema.String }),
    ),
    children: Schema.Array(Schema.Union([Schema.String, XmlElement])),
    prefixes: Schema.optionalKey(
      Schema.Array(strict({ prefix: Schema.String, namespace: Schema.String })),
    ),
  }),
).annotate({ identifier: "XmlElement" });

const fail = (message: string): never => {
  throw new Error(message);
};

const parseName = (name: string): { namespace: string; local: string } => {
  const match = /^(?:\{([^}]*)\})?([^{}]+)$/.exec(name);
  if (!match || !isNCName(match[2]!)) return fail(`Invalid XML name ${JSON.stringify(name)}`);
  return { namespace: match[1] ?? "", local: match[2]! };
};

/**
 * Builds an {@link XmlElement}. Names are written `{namespace}local`, or `local` for no namespace.
 *
 * @example xmlElement("{urn:x}Item", { id: "1" }, [xmlElement("{urn:x}Note", {}, "text")])
 */
export const xmlElement = (
  name: string,
  attributes: Readonly<Record<string, string>> = {},
  children: string | ReadonlyArray<XmlElement | string> = [],
): XmlElement => ({
  ...parseName(name),
  attributes: Object.entries(attributes).map(([key, value]) => ({ ...parseName(key), value })),
  children: typeof children === "string" ? [children] : children,
});

const NAME_BOUNDARY = /[\s<>&"'()[\]{}/|@=,;!?*+$#%^`~\\]/;
/** Bound prefixes followed by a colon in `value`; values are opaque, so this may over-report. */
function mentionedPrefixes(value: string, bound: Readonly<Record<string, string>>): string[] {
  const found: string[] = [];
  let boundary = 0;
  for (let colon = value.indexOf(":"); colon !== -1; colon = value.indexOf(":", colon + 1)) {
    let start = colon;
    while (start > boundary && !NAME_BOUNDARY.test(value[start - 1]!)) start--;
    boundary = colon + 1;
    const prefix = value.slice(start, colon);
    if (prefix && prefix !== "xml" && Object.hasOwn(bound, prefix)) found.push(prefix);
  }
  return found;
}

export function fromXmlNode(node: XmlNode): XmlElement {
  const prefixes = new Map<string, string>();
  const scan = (value: string) => {
    for (const p of mentionedPrefixes(value, node.namespaces)) prefixes.set(p, node.namespaces[p]!);
  };
  for (const a of node.attributes) {
    scan(a.value);
    // An unprefixed xsi:type is in the default namespace, which encoding sets to the element's.
    const unprefixedType = a.namespace === XSI && a.local === "type" && !a.value.includes(":");
    const inherited = node.namespaces[""] ?? "";
    if (unprefixedType && inherited !== node.namespace) prefixes.set("", inherited);
  }
  for (const child of node.content) if (typeof child === "string") scan(child);
  return {
    namespace: node.namespace,
    local: node.local,
    attributes: node.attributes.map(({ namespace, local, value }) => ({ namespace, local, value })),
    children: node.content.map((c) => (typeof c === "string" ? c : fromXmlNode(c))),
    ...(prefixes.size
      ? { prefixes: [...prefixes].map(([prefix, namespace]) => ({ prefix, namespace })) }
      : {}),
  };
}

function record(value: unknown, keys: readonly string[], what: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return fail(`Expected ${what}`);
  if (Object.keys(value).some((k) => !keys.includes(k))) fail(`Unexpected property in ${what}`);
  return value as Record<string, unknown>;
}
const string = (value: unknown, what: string): string =>
  typeof value === "string" ? value : fail(`Expected string ${what}`);
const list = (value: unknown, what: string): readonly unknown[] =>
  Array.isArray(value) ? value : fail(`Expected array ${what}`);
const ncName = (value: unknown): string =>
  typeof value === "string" && isNCName(value)
    ? value
    : fail(`Invalid XML name ${JSON.stringify(value)}`);

/**
 * Serializes a tree that declares every prefix it uses, so it is valid wherever it is embedded.
 * `scope` holds the bindings made by enclosing elements of the same tree.
 */
export function encodeXmlElement(
  value: unknown,
  depth = 0,
  scope: ReadonlyMap<string, string> = new Map([["xml", XML_NS]]),
): string {
  if (depth > 128) fail("Value nesting limit exceeded");
  const element = record(
    value,
    ["namespace", "local", "attributes", "children", "prefixes"],
    "XML element",
  );
  const namespace = string(element.namespace, "namespace");
  const local = ncName(element.local);
  if (namespace === XMLNS_NS) fail("Reserved XML namespace");
  const bindings = new Map(scope);
  let declarations = "";
  const declare = (prefix: string, uri: string) => {
    if (bindings.get(prefix) === uri) return;
    bindings.set(prefix, uri);
    declarations += ` xmlns${prefix ? `:${prefix}` : ""}="${escapeXmlAttribute(uri)}"`;
  };
  const pinned = new Set<string>();
  for (const item of element.prefixes === undefined ? [] : list(element.prefixes, "prefixes")) {
    const entry = record(item, ["prefix", "namespace"], "XML prefix");
    const prefix = entry.prefix === "" ? "" : ncName(entry.prefix);
    const uri = string(entry.namespace, "namespace");
    if (pinned.has(prefix)) fail(`Duplicate XML prefix ${prefix}`);
    if (prefix === "xml" || prefix === "xmlns" || uri === XML_NS || uri === XMLNS_NS)
      fail("Reserved XML prefix or namespace");
    if (prefix && !uri) fail(`XML prefix ${prefix} needs a namespace`);
    pinned.add(prefix);
    declare(prefix, uri);
  }
  const prefixFor = (uri: string): string => {
    for (const [prefix, bound] of bindings) if (prefix && bound === uri) return prefix;
    let prefix = uri === XSI ? "xsi" : "n0";
    for (let i = 1; bindings.has(prefix); i++) prefix = `n${i}`;
    declare(prefix, uri);
    return prefix;
  };
  let name = local;
  if (namespace === XML_NS) name = `xml:${local}`;
  else if (!pinned.has("")) declare("", namespace);
  else if (bindings.get("") !== namespace) {
    if (!namespace) fail(`Element ${local} without a namespace cannot bind a default namespace`);
    name = `${prefixFor(namespace)}:${local}`;
  }
  let attributes = "";
  const seen = new Set<string>();
  for (const item of list(element.attributes, "attributes")) {
    const a = record(item, ["namespace", "local", "value"], "XML attribute");
    const attribute = { namespace: string(a.namespace, "namespace"), local: ncName(a.local) };
    const text = string(a.value, "attribute value");
    if (attribute.namespace === XMLNS_NS || (!attribute.namespace && attribute.local === "xmlns"))
      fail("Namespace declarations are not attributes; use prefixes");
    if (seen.has(expanded(attribute))) fail(`Duplicate XML attribute ${expanded(attribute)}`);
    seen.add(expanded(attribute));
    const prefix = attribute.namespace ? `${prefixFor(attribute.namespace)}:` : "";
    attributes += ` ${prefix}${attribute.local}="${escapeXmlAttribute(text)}"`;
    if (attribute.namespace === XSI && attribute.local === "type" && text.includes(":")) {
      const used = text.trim().split(":")[0]!;
      if (!bindings.has(used)) fail(`xsi:type uses undeclared prefix ${used}; add it to prefixes`);
    }
  }
  const content = list(element.children, "children")
    .map((c) => (typeof c === "string" ? escapeXml(c) : encodeXmlElement(c, depth + 1, bindings)))
    .join("");
  const start = `<${name}${declarations}${attributes}`;
  return content ? `${start}>${content}</${name}>` : `${start}/>`;
}

/** Serializes an element as standalone XML, without an XML declaration. Throws if it is invalid. */
export const xmlToString = (element: XmlElement): string => encodeXmlElement(element);

const admits = ({ namespace }: Wildcard, uri: string): boolean => {
  if (namespace === "##any") return true;
  if ("other" in namespace) return uri !== "" && uri !== namespace.other;
  return namespace.includes(uri);
};
export const checkWildcard = (
  wildcard: Wildcard,
  items: readonly { readonly namespace: string; readonly local: string }[],
): void => {
  if (items.length < wildcard.min || (wildcard.max !== "unbounded" && items.length > wildcard.max))
    fail("Invalid occurrence count for wildcard content");
  for (const item of items)
    if (!admits(wildcard, item.namespace))
      fail(`Wildcard does not permit ${expanded(item)} because of its namespace`);
};
export function encodeWildcard(wildcard: Wildcard, value: unknown, depth = 0): string {
  const items = list(value, "$any");
  const content = items.map((item) => encodeXmlElement(item, depth)).join("");
  checkWildcard(wildcard, items as readonly XmlElement[]);
  return content;
}

/** Schema for the `$any` property of a type with this wildcard. Used by generated code. */
export const xmlAny = (wildcard: Wildcard): Schema.Codec<ReadonlyArray<XmlElement>> => {
  let schema: Schema.Codec<ReadonlyArray<XmlElement>> = Schema.Array(XmlElement);
  if (wildcard.min > 0) schema = schema.check(Schema.isMinLength(wildcard.min));
  if (wildcard.max !== "unbounded") schema = schema.check(Schema.isMaxLength(wildcard.max));
  return schema.check(
    Schema.makeFilter((items) => {
      try {
        encodeWildcard(wildcard, items);
        return true;
      } catch (e) {
        return e instanceof Error ? e.message : "Invalid wildcard content";
      }
    }),
  );
};
