/**
 * Plain, immutable XML trees: the content of `xs:any` wildcards.
 *
 * Wherever a name is expected, a string means `{namespace}local`, and a string without braces
 * means no namespace. It never means "any namespace".
 */
import { Option, Result } from "effect";
import type { XmlParseError } from "../errors.js";
import type { Name } from "../model/index.js";
import { isNCName, parseXml, parseXmlTemplate, type XmlNode } from "../xml.js";
import { type Attribute, Element, encodeXmlElement, fromXmlNode } from "./xml-element.js";

export type { Name } from "../model/index.js";
export { type Attribute, Element, type Prefix, wildcard } from "./xml-element.js";

/** Attribute values by name. A key is `local`, or `{namespace}local` for a namespaced attribute. */
export type Attributes = Readonly<Record<string, string>>;
/** Text, one element, or elements and text in document order. */
export type Children = string | Element | ReadonlyArray<Element | string>;
/** Builds elements in one namespace. */
export interface Namespace {
  (local: string, children?: Children): Element;
  (local: string, attributes: Attributes, children?: Children): Element;
  /** A name in this namespace, for the readers. */
  readonly name: (local: string) => Name;
}

const checkLocal = (local: string): string => {
  if (!isNCName(local)) throw new Error(`Invalid XML name ${JSON.stringify(local)}`);
  return local;
};
const toName = (name: string | Name): Name => {
  if (typeof name !== "string") return { namespace: name.namespace, local: checkLocal(name.local) };
  const match = /^\{([^{}]*)\}(.*)$/s.exec(name);
  return { namespace: match?.[1] ?? "", local: checkLocal(match?.[2] ?? name) };
};
const isElement = (value: unknown): value is Element =>
  typeof value === "object" &&
  value !== null &&
  Array.isArray((value as Element).attributes) &&
  Array.isArray((value as Element).children);
const isChildren = (value: unknown): value is Children =>
  typeof value === "string" || Array.isArray(value) || isElement(value);

/** Text has no boundaries on the wire, so neighbours merge and empty text disappears. */
const normalize = (children: Children): ReadonlyArray<Element | string> => {
  const out: (Element | string)[] = [];
  for (const child of typeof children === "string" || isElement(children) ? [children] : children) {
    const previous = out.at(-1);
    if (child === "") continue;
    if (typeof child === "string" && typeof previous === "string")
      out[out.length - 1] = previous + child;
    else out.push(child);
  }
  return out;
};

const build = (name: Name, second?: Attributes | Children, third: Children = []): Element => {
  const [attributes, children] = isChildren(second) ? [{}, second] : [second ?? {}, third];
  return {
    ...name,
    attributes: Object.entries(attributes).map(([key, value]) => ({ ...toName(key), value })),
    children: normalize(children),
  };
};

/**
 * Builds an element. Throws if a name is not a valid XML name.
 *
 * @example XmlAny.element("{urn:b}Box", { id: "1" }, XmlAny.element("{urn:b}Lid", "blue"))
 */
export function element(name: string | Name, children?: Children): Element;
export function element(name: string | Name, attributes: Attributes, children?: Children): Element;
export function element(
  name: string | Name,
  second?: Attributes | Children,
  third?: Children,
): Element {
  return build(toName(name), second, third);
}

const makeNamespace = (uri: string): Namespace => {
  const name = (local: string): Name => ({ namespace: uri, local: checkLocal(local) });
  const make = (local: string, second?: Attributes | Children, third?: Children) =>
    build(name(local), second, third);
  // A function's own `name` is read-only, so it has to be redefined rather than assigned.
  return Object.defineProperty(make, "name", { value: name }) as unknown as Namespace;
};
export {
  /**
   * Builds elements in one namespace; `""` builds elements without a namespace.
   *
   * @example const b = XmlAny.namespace("urn:b"); b("Box", { id: "1" }, [b("Lid", "blue")])
   */
  makeNamespace as namespace,
};

const interpolate = (value: unknown): string | readonly (XmlNode | string)[] => {
  if (typeof value === "string") return value;
  if (!isChildren(value)) throw new Error("Expected a string, an element, or an array of them");
  return normalize(value).map((child) =>
    typeof child === "string" ? child : parseXml(encodeXmlElement(child)),
  );
};

/**
 * Parses an XML literal with exactly one root element. Interpolated strings are always text, in
 * content or in an attribute value, where `id=${id}` needs no quotes. Elements can be interpolated
 * as children. Prefixes must be declared in the template.
 *
 * The source is read raw: a backslash is a backslash, and whitespace between elements is kept.
 * Throws `XmlParseError`; use {@link parse} for XML that is not a literal.
 */
export const xml = (strings: TemplateStringsArray, ...values: readonly Children[]): Element =>
  fromXmlNode(parseXmlTemplate(strings.raw, (index) => interpolate(values[index]), "XmlAny.xml"));

/** Parses a document with the limits applied to SOAP messages. DTDs and entities are rejected. */
export const parse = (text: string): Result.Result<Element, XmlParseError> =>
  Result.try({
    try: () => fromXmlNode(parseXml(text, "XmlAny.parse")),
    catch: (e) => e as XmlParseError,
  });

const matcher = (name: string | Name) => {
  const { namespace, local } = toName(name);
  return (candidate: Name) => candidate.namespace === namespace && candidate.local === local;
};

/** Child elements with this name, in document order. */
export const children = (parent: Element, name: string | Name): ReadonlyArray<Element> => {
  const matches = matcher(name);
  return parent.children.filter((c): c is Element => typeof c !== "string" && matches(c));
};

/** The first child element with this name. */
export const child = (parent: Element, name: string | Name): Option.Option<Element> =>
  Option.fromUndefinedOr(children(parent, name)[0]);

/**
 * The text directly inside the first child element with this name: `""` if that element is empty,
 * and `None` if there is no such element. Text of nested elements is not included.
 */
export const text = (parent: Element, name: string | Name): Option.Option<string> =>
  Option.map(child(parent, name), (c) => c.children.filter((t) => typeof t === "string").join(""));

/** The value of an attribute of this element. */
export const attribute = (self: Element, name: string | Name): Option.Option<string> => {
  const matches = matcher(name);
  return Option.fromUndefinedOr(self.attributes.find((a: Attribute) => matches(a))?.value);
};

const serialize = (self: Element): string => encodeXmlElement(self);
export {
  /** Serializes an element as standalone XML, declaring every prefix. Throws if it is invalid. */
  serialize as toString,
};
