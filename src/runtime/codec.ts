import { Schema } from "effect";
import {
  type Attribute,
  type Choice,
  type Element,
  expanded,
  type Primitive,
  type Type,
} from "../model/index.js";
import { attr, escapeXml, escapeXmlAttribute, qname, type XmlNode, XSI } from "../xml.js";
import { checkWildcard, encodeWildcard, fromXmlNode } from "./xml-element.js";

export type Types = Readonly<Record<string, Type>>;
type Scalar = Extract<Type, { kind: "primitive" }>;
export const integerRanges: Readonly<Record<string, readonly [bigint, bigint]>> = {
  byte: [-128n, 127n],
  short: [-32768n, 32767n],
  int: [-2147483648n, 2147483647n],
  unsignedByte: [0n, 255n],
  unsignedShort: [0n, 65535n],
  unsignedInt: [0n, 4294967295n],
  long: [-9223372036854775808n, 9223372036854775807n],
  unsignedLong: [0n, 18446744073709551615n],
};
export const bigintPrimitives = new Set<Primitive>([
  "integer",
  "nonPositiveInteger",
  "negativeInteger",
  "nonNegativeInteger",
  "positiveInteger",
  "long",
  "unsignedLong",
]);
export const stringPrimitives = new Set<Primitive>([
  "string",
  "normalizedString",
  "token",
  "language",
  "NMTOKEN",
  "Name",
  "NCName",
  "ID",
  "IDREF",
  "anyURI",
]);
export const temporalPrimitives = new Set<Primitive>([
  "date",
  "dateTime",
  "time",
  "duration",
  "gYear",
  "gYearMonth",
  "gMonthDay",
  "gDay",
  "gMonth",
]);
export const binaryPrimitives = new Set<Primitive>(["base64Binary", "hexBinary"]);
export const lexicalPrimitives = new Set<Primitive>([
  ...stringPrimitives,
  ...temporalPrimitives,
  ...binaryPrimitives,
  "decimal",
]);
function fail(message: string): never {
  throw new Error(message);
}
const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : fail("Expected an object");
const known = (value: Record<string, unknown>, names: readonly string[]) => {
  if (Object.keys(value).some((k) => !names.includes(k))) fail("Unexpected property");
};
const typeAt = (types: Types, id: string): Type => types[id] ?? fail(`Unknown type ${id}`);
const decimalKey = (text: string): string => {
  const negative = text.startsWith("-");
  const [a = "", b = ""] = text.replace(/^[+-]/, "").split(".");
  const whole = a.replace(/^0+/, "") || "0";
  const fraction = b.replace(/0+$/, "");
  return `${negative && (whole !== "0" || fraction) ? "-" : ""}${whole}.${fraction}`;
};
const defaultWhiteSpace = (p: Primitive): "preserve" | "replace" | "collapse" =>
  p === "string" ? "preserve" : p === "normalizedString" ? "replace" : "collapse";
const applyWhiteSpace = (value: string, mode: "preserve" | "replace" | "collapse"): string =>
  mode === "preserve"
    ? value
    : mode === "replace"
      ? value.replace(/[\t\n\r]/g, " ")
      : value.replace(/[\t\n\r ]+/g, " ").trim();

function checkTimezone(tz: string | undefined): void {
  if (tz && tz !== "Z") {
    const h = Number(tz.slice(1, 3)),
      m = Number(tz.slice(4));
    if (h > 14 || m > 59 || (h === 14 && m !== 0)) fail("Invalid timezone");
  }
}

function temporal(
  value: string,
  kind:
    | "date"
    | "dateTime"
    | "time"
    | "duration"
    | "gYear"
    | "gYearMonth"
    | "gMonthDay"
    | "gDay"
    | "gMonth",
): void {
  if (kind === "duration") {
    const match =
      /^-?P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(
        value,
      );
    if (!match) throw new Error("Invalid duration");
    const hasDate = match[1] !== undefined || match[2] !== undefined || match[3] !== undefined;
    const hasTime = match[4] !== undefined || match[5] !== undefined || match[6] !== undefined;
    if ((!hasDate && !hasTime) || (value.includes("T") && !hasTime)) fail("Invalid duration");
    return;
  }
  const zone = "(Z|[+-]\\d{2}:\\d{2})?";
  if (kind === "gYear") {
    const match = new RegExp(`^(-?(?:[0-9]{4}|[1-9][0-9]{4,}))${zone}$`).exec(value);
    if (!match || BigInt(match[1]!) === 0n) throw new Error("Invalid gYear");
    checkTimezone(match[2]);
    return;
  }
  if (kind === "gYearMonth") {
    const match = new RegExp(`^(-?(?:[0-9]{4}|[1-9][0-9]{4,}))-(\\d{2})${zone}$`).exec(value);
    if (!match) throw new Error("Invalid gYearMonth");
    const month = Number(match[2]);
    if (BigInt(match[1]!) === 0n || month < 1 || month > 12) fail("Invalid gYearMonth");
    checkTimezone(match[3]);
    return;
  }
  if (kind === "gMonthDay") {
    const match = new RegExp(`^--(\\d{2})-(\\d{2})${zone}$`).exec(value);
    if (!match) throw new Error("Invalid gMonthDay");
    const month = Number(match[1]),
      day = Number(match[2]);
    const days = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (month < 1 || month > 12 || day < 1 || day > days[month - 1]!) fail("Invalid gMonthDay");
    checkTimezone(match[3]);
    return;
  }
  if (kind === "gDay") {
    const match = new RegExp(`^---(\\d{2})${zone}$`).exec(value);
    if (!match) throw new Error("Invalid gDay");
    const day = Number(match[1]);
    if (day < 1 || day > 31) fail("Invalid gDay");
    checkTimezone(match[2]);
    return;
  }
  if (kind === "gMonth") {
    const match = new RegExp(`^--(\\d{2})(?:--)?${zone}$`).exec(value);
    if (!match) throw new Error("Invalid gMonth");
    const month = Number(match[1]);
    if (month < 1 || month > 12) fail("Invalid gMonth");
    checkTimezone(match[2]);
    return;
  }
  const date = "(-?(?:[0-9]{4}|[1-9][0-9]{4,}))-(\\d{2})-(\\d{2})";
  const time = "(\\d{2}):(\\d{2}):(\\d{2})(\\.\\d+)?";
  const match = new RegExp(
    `^${kind === "time" ? time : date + (kind === "dateTime" ? `T${time}` : "")}${zone}$`,
  ).exec(value);
  if (!match) fail(`Invalid ${kind}`);
  if (kind !== "time") {
    const year = BigInt(match![1]!);
    const month = Number(match![2]);
    const day = Number(match![3]);
    const leap = year % 4n === 0n && (year % 100n !== 0n || year % 400n === 0n);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (year === 0n || month < 1 || month > 12 || day < 1 || day > days[month - 1]!)
      fail(`Invalid ${kind} calendar date`);
  }
  if (kind !== "date") {
    const offset = kind === "time" ? 1 : 4;
    const hour = Number(match![offset]),
      minute = Number(match![offset + 1]),
      second = Number(match![offset + 2]),
      fraction = match![offset + 3];
    if (
      hour > 24 ||
      minute > 59 ||
      second > 59 ||
      (hour === 24 && (minute !== 0 || second !== 0 || (fraction && /[1-9]/.test(fraction))))
    )
      fail(`Invalid ${kind} clock time`);
  }
  checkTimezone(match!.at(-1));
}

// oxlint-disable-next-line eslint/no-misleading-character-class -- XML names permit individual combining code points after the first character.
const nmtokenRe = /^[_\p{L}\p{N}.:\-\u00B7\u0300-\u036F\u203F-\u2040]+$/u;
// oxlint-disable-next-line eslint/no-misleading-character-class -- XML names permit individual combining code points after the first character.
const nameRe = /^[_\p{L}:][_\p{L}\p{N}.:\-\u00B7\u0300-\u036F\u203F-\u2040]*$/u;
// oxlint-disable-next-line eslint/no-misleading-character-class -- XML names permit individual combining code points after the first character.
const ncnameRe = /^[_\p{L}][_\p{L}\p{N}.\-\u00B7\u0300-\u036F\u203F-\u2040]*$/u;
const languageRe = /^[a-zA-Z]{1,8}(?:-[a-zA-Z0-9]{1,8})*$/;

export function parsePrimitive(primitive: Primitive, value: string): unknown {
  if (primitive === "string") {
    escapeXml(value);
    return value;
  }
  if (primitive === "normalizedString") {
    escapeXml(value);
    return applyWhiteSpace(value, "replace");
  }
  const text = applyWhiteSpace(value, "collapse");
  if (primitive === "token") {
    escapeXml(value);
    return text;
  }
  if (primitive === "language") {
    if (!languageRe.test(text)) fail("Invalid language");
    return text;
  }
  if (primitive === "NMTOKEN") {
    if (!nmtokenRe.test(text)) fail("Invalid NMTOKEN");
    return text;
  }
  if (primitive === "Name") {
    if (!nameRe.test(text)) fail("Invalid Name");
    return text;
  }
  if (primitive === "NCName" || primitive === "ID" || primitive === "IDREF") {
    if (!ncnameRe.test(text)) fail(`Invalid ${primitive}`);
    return text;
  }
  if (primitive === "anyURI") {
    escapeXml(value);
    if (
      /%(?![0-9a-fA-F]{2})/.test(text) ||
      text.indexOf("#") !== text.lastIndexOf("#") ||
      /\s/.test(text)
    )
      fail("Invalid anyURI");
    return text;
  }
  if (primitive === "boolean") {
    if (text === "true" || text === "1") return true;
    if (text === "false" || text === "0") return false;
    return fail("Invalid boolean");
  }
  if (primitive === "decimal") {
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) fail("Invalid decimal");
    return text;
  }
  if (temporalPrimitives.has(primitive)) {
    temporal(
      text,
      primitive as
        | "date"
        | "dateTime"
        | "time"
        | "duration"
        | "gYear"
        | "gYearMonth"
        | "gMonthDay"
        | "gDay"
        | "gMonth",
    );
    return text;
  }
  if (primitive === "float" || primitive === "double") {
    if (text === "INF") return Infinity;
    if (text === "-INF") return -Infinity;
    if (text === "NaN") return NaN;
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text))
      fail("Invalid floating point value");
    return primitive === "float" ? Math.fround(Number(text)) : Number(text);
  }
  if (primitive === "base64Binary") {
    const compact = text.replaceAll(" ", "");
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(compact))
      fail("Invalid base64");
    const bytes = Uint8Array.from(atob(compact), (c) => c.charCodeAt(0));
    if (base64(bytes) !== compact) fail("Noncanonical base64 padding bits");
    return bytes;
  }
  if (primitive === "hexBinary") {
    if (text.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(text)) fail("Invalid hexBinary");
    const bytes = new Uint8Array(text.length / 2);
    for (let i = 0; i < bytes.length; i++)
      bytes[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16);
    return bytes;
  }
  if (!/^[+-]?\d+$/.test(text)) fail("Invalid integer");
  const number = BigInt(text);
  if (primitive === "nonPositiveInteger" && number > 0n) fail("Integer out of range");
  if (primitive === "negativeInteger" && number >= 0n) fail("Integer out of range");
  if (primitive === "nonNegativeInteger" && number < 0n) fail("Integer out of range");
  if (primitive === "positiveInteger" && number <= 0n) fail("Integer out of range");
  const bounds = integerRanges[primitive];
  if (bounds && (number < bounds[0] || number > bounds[1])) fail("Integer out of range");
  return bigintPrimitives.has(primitive) ? number : Number(number);
}
function base64(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
}
function hex(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += byte.toString(16).padStart(2, "0").toUpperCase();
  return text;
}
function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}
function compareDecimal(a: string, b: string): number {
  const split = (s: string) => {
    const neg = s.startsWith("-");
    const [w = "", f = ""] = s.replace(/^[+-]/, "").split(".");
    const whole = w.replace(/^0+/, "");
    const frac = f.replace(/0+$/, "");
    const zero = whole === "" && frac === "";
    return { neg: zero ? false : neg, whole, frac };
  };
  const x = split(a),
    y = split(b);
  if (x.neg !== y.neg) return x.neg ? -1 : 1;
  const sign = x.neg ? -1 : 1;
  if (x.whole.length !== y.whole.length) return (x.whole.length < y.whole.length ? -1 : 1) * sign;
  if (x.whole !== y.whole) return (x.whole < y.whole ? -1 : 1) * sign;
  if (x.frac !== y.frac) return (x.frac < y.frac ? -1 : 1) * sign;
  return 0;
}
function compareValues(primitive: Primitive, a: unknown, b: unknown): number | undefined {
  if (typeof a === "bigint" && typeof b === "bigint") return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === "number" && typeof b === "number") {
    if (Number.isNaN(a) || Number.isNaN(b)) return undefined;
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (primitive === "decimal") return compareDecimal(String(a), String(b));
  if (temporalPrimitives.has(primitive)) {
    const sa = String(a),
      sb = String(b);
    return sa < sb ? -1 : sa > sb ? 1 : 0;
  }
  return undefined;
}
function checkFacets(type: Scalar, value: unknown, lexical: string): void {
  const facets = type.facets;
  if (!facets) return;
  if (
    facets.length !== undefined ||
    facets.minLength !== undefined ||
    facets.maxLength !== undefined
  ) {
    const len =
      value instanceof Uint8Array
        ? value.length
        : typeof value === "string"
          ? [...value].length
          : undefined;
    if (len !== undefined) {
      if (facets.length !== undefined && len !== facets.length)
        fail("Value length does not match length facet");
      if (facets.minLength !== undefined && len < facets.minLength)
        fail("Value shorter than minLength facet");
      if (facets.maxLength !== undefined && len > facets.maxLength)
        fail("Value longer than maxLength facet");
    }
  }
  if (facets.pattern) {
    for (const p of facets.pattern) {
      if (!new RegExp(`^(?:${p})$`).test(lexical)) fail("Value does not match pattern facet");
    }
  }
  if (facets.totalDigits !== undefined || facets.fractionDigits !== undefined) {
    const [whole = "", frac = ""] = lexical.replace(/^[+-]/, "").split(".");
    const sigWhole = whole.replace(/^0+/, "");
    const sigFrac = frac.replace(/0+$/, "");
    const total =
      sigWhole === "" ? sigFrac.replace(/^0+/, "").length || 1 : sigWhole.length + sigFrac.length;
    if (facets.totalDigits !== undefined && total > facets.totalDigits)
      fail("Value exceeds totalDigits facet");
    if (facets.fractionDigits !== undefined && sigFrac.length > facets.fractionDigits)
      fail("Value exceeds fractionDigits facet");
  }
  if (facets.minInclusive !== undefined) {
    const cmp = compareValues(
      type.primitive,
      value,
      parsePrimitive(type.primitive, facets.minInclusive),
    );
    if (cmp === undefined || cmp < 0) fail("Value below minInclusive facet");
  }
  if (facets.maxInclusive !== undefined) {
    const cmp = compareValues(
      type.primitive,
      value,
      parsePrimitive(type.primitive, facets.maxInclusive),
    );
    if (cmp === undefined || cmp > 0) fail("Value above maxInclusive facet");
  }
  if (facets.minExclusive !== undefined) {
    const cmp = compareValues(
      type.primitive,
      value,
      parsePrimitive(type.primitive, facets.minExclusive),
    );
    if (cmp === undefined || cmp <= 0) fail("Value not above minExclusive facet");
  }
  if (facets.maxExclusive !== undefined) {
    const cmp = compareValues(
      type.primitive,
      value,
      parsePrimitive(type.primitive, facets.maxExclusive),
    );
    if (cmp === undefined || cmp >= 0) fail("Value not below maxExclusive facet");
  }
}
function valuesEqual(primitive: Primitive, a: unknown, b: unknown): boolean {
  if (a instanceof Uint8Array && b instanceof Uint8Array) return bytesEqual(a, b);
  if (primitive === "decimal") return decimalKey(String(a)) === decimalKey(String(b));
  return Object.is(a, b) || a === b;
}
function checkFixed(type: Scalar, fixed: string, value: unknown, label: string): void {
  const expected = decodePrimitive(type, fixed);
  if (!valuesEqual(type.primitive, expected, value))
    fail(`Value for ${label} does not match fixed value "${fixed}"`);
}
function enumeration(type: Scalar, value: unknown): void {
  if (!type.enumeration) return;
  if (
    !type.enumeration.some((v) =>
      valuesEqual(type.primitive, parsePrimitive(type.primitive, v), value),
    )
  )
    fail("Value is outside enumeration");
}
export function decodePrimitive(type: Scalar, raw: string): unknown {
  const ws = type.facets?.whiteSpace ?? defaultWhiteSpace(type.primitive);
  const lexical = applyWhiteSpace(raw, ws);
  const value = parsePrimitive(type.primitive, lexical);
  enumeration(type, value);
  checkFacets(type, value, lexical);
  return value;
}
export function formatPrimitive(type: Scalar, value: unknown): string {
  const p = type.primitive;
  let text: string;
  if (stringPrimitives.has(p) || temporalPrimitives.has(p) || p === "decimal") {
    if (typeof value !== "string") return fail("Expected string");
    text = value;
  } else if (p === "boolean") {
    if (typeof value !== "boolean") return fail("Expected boolean");
    text = String(value);
  } else if (p === "base64Binary") {
    if (!(value instanceof Uint8Array)) return fail("Expected Uint8Array");
    text = base64(value);
  } else if (p === "hexBinary") {
    if (!(value instanceof Uint8Array)) return fail("Expected Uint8Array");
    text = hex(value);
  } else if (bigintPrimitives.has(p)) {
    if (typeof value !== "bigint") return fail("Expected bigint");
    text = String(value);
  } else {
    if (typeof value !== "number") return fail("Expected number");
    text = Number.isNaN(value)
      ? "NaN"
      : value === Infinity
        ? "INF"
        : value === -Infinity
          ? "-INF"
          : String(value);
  }
  const ws = type.facets?.whiteSpace ?? defaultWhiteSpace(p);
  if (ws === "replace" && /[\t\n\r]/.test(text)) fail("Invalid whitespace");
  if (ws === "collapse" && text !== applyWhiteSpace(text, "collapse")) fail("Invalid whitespace");
  const parsed = parsePrimitive(p, text);
  enumeration(type, parsed);
  checkFacets(type, parsed, text);
  return text;
}
const matches = (
  a: { namespace: string; local: string },
  b: { namespace: string; local: string },
) => a.namespace === b.namespace && a.local === b.local;
const repeated = (element: Element) => element.max === "unbounded" || element.max > 1;
const checkCount = (e: Element, n: number) => {
  if (n < e.min || (e.max !== "unbounded" && n > e.max))
    fail(`Invalid occurrence count for ${e.local}`);
};
type Complex = Extract<Type, { kind: "complex" }>;
/** Local names of every element that belongs to one of the type's nested choices. */
export const choiceMembers = (type: Complex): ReadonlySet<string> =>
  new Set(
    type.choices?.flatMap((c) => c.alternatives.flatMap((a) => [...a.required, ...a.optional])),
  );
/** True when the present element names form one of the combinations the choice permits. */
export const permitsChoice = (choice: Choice, present: ReadonlySet<string>): boolean => {
  const members = new Set(choice.alternatives.flatMap((a) => [...a.required, ...a.optional]));
  const chosen = [...members].filter((name) => present.has(name));
  return choice.alternatives.some(
    (a) =>
      a.required.every((name) => present.has(name)) &&
      chosen.every((name) => a.required.includes(name) || a.optional.includes(name)),
  );
};
const checkChoices = (type: Complex, present: ReadonlySet<string>): void => {
  for (const choice of type.choices ?? [])
    if (!permitsChoice(choice, present)) {
      const branches = choice.alternatives
        .map((a) => [...a.required, ...a.optional.map((name) => `${name}?`)].join(" + ") || "none")
        .join(" | ");
      fail(`Expected exactly one choice branch: ${branches}`);
    }
};

function encodeAttributes(
  attrDefs: readonly Attribute[],
  attrs: Record<string, unknown>,
  types: Types,
): string {
  known(
    attrs,
    attrDefs.map((a) => a.local),
  );
  let out = "";
  for (const [i, a] of attrDefs.entries()) {
    const v = Object.hasOwn(attrs, a.local) ? attrs[a.local] : undefined;
    if (v === undefined) {
      if (a.required) fail(`Missing attribute ${a.local}`);
      continue;
    }
    const t = typeAt(types, a.type);
    if (t.kind !== "primitive") fail("Non-primitive attribute");
    const formatted = formatPrimitive(t, v);
    if (a.fixed !== undefined)
      checkFixed(t, a.fixed, parsePrimitive(t.primitive, formatted), a.local);
    const lexical = escapeXmlAttribute(formatted);
    out += a.namespace
      ? ` xmlns:a${i}="${escapeXmlAttribute(a.namespace)}" a${i}:${a.local}="${lexical}"`
      : ` ${a.local}="${lexical}"`;
  }
  return out;
}

function decodeAttributes(
  attrDefs: readonly Attribute[],
  xmlAttrs: readonly {
    readonly namespace: string;
    readonly local: string;
    readonly value: string;
  }[],
  types: Types,
): Record<string, unknown> {
  const attrs: Record<string, unknown> = Object.create(null);
  for (const a of attrDefs) {
    const text = xmlAttrs.find((n) => matches(a, n))?.value;
    const t = typeAt(types, a.type);
    if (t.kind !== "primitive") fail("Non-primitive attribute");
    if (text === undefined) {
      if (a.required) fail(`Missing attribute ${a.local}`);
      if (a.default !== undefined) attrs[a.local] = decodePrimitive(t, a.default);
      else if (a.fixed !== undefined) attrs[a.local] = decodePrimitive(t, a.fixed);
      continue;
    }
    const decoded = decodePrimitive(t, text);
    if (a.fixed !== undefined) checkFixed(t, a.fixed, decoded, a.local);
    attrs[a.local] = decoded;
  }
  return attrs;
}

function decodeScalarElement(element: Element, baseType: Scalar, rawText: string): unknown {
  if (rawText === "" && element.default !== undefined)
    return decodePrimitive(baseType, element.default);
  if (rawText === "" && element.fixed !== undefined)
    return decodePrimitive(baseType, element.fixed);
  const decoded = decodePrimitive(baseType, rawText);
  if (element.fixed !== undefined) checkFixed(baseType, element.fixed, decoded, element.local);
  return decoded;
}

function decodeDefaultElement(element: Element, types: Types): unknown {
  const t = typeAt(types, element.type);
  if (t.kind === "primitive") return decodePrimitive(t, element.default!);
  if (t.kind === "simpleContent") {
    const base = typeAt(types, t.base);
    if (base.kind !== "primitive") fail("simpleContent base must be primitive");
    const result: Record<string, unknown> = Object.create(null);
    result.$value = decodePrimitive(base, element.default!);
    if (t.attributes.length) {
      const attrs = decodeAttributes(t.attributes, [], types);
      if (Object.keys(attrs).length > 0) result.$attributes = attrs;
    }
    return result;
  }
  return fail("Default value is only supported on primitive or simpleContent elements");
}

export function encodeElement(element: Element, value: unknown, types: Types, depth = 0): string {
  if (depth > 128) fail("Value nesting limit exceeded");
  const tag = `v:${element.local}`;
  // Namespace-less elements must not inherit the parent's default namespace.
  const name = element.namespace ? tag : element.local;
  let start = `<${name}${element.namespace ? ` xmlns:v="${escapeXmlAttribute(element.namespace)}"` : ' xmlns=""'}`;
  if (value === null) {
    if (!element.nillable) fail(`Non-nillable ${element.local}`);
    return `${start} xmlns:xsi="${XSI}" xsi:nil="true"/>`;
  }
  const type = typeAt(types, element.type);
  if (type.kind === "primitive") {
    const formatted = formatPrimitive(type, value);
    if (element.fixed !== undefined)
      checkFixed(type, element.fixed, parsePrimitive(type.primitive, formatted), element.local);
    return `${start}>${escapeXml(formatted)}</${name}>`;
  }
  if (type.kind === "simpleContent") {
    const base = typeAt(types, type.base);
    if (base.kind !== "primitive") fail("simpleContent base must be primitive");
    const record = object(value);
    known(record, type.attributes.length ? ["$value", "$attributes"] : ["$value"]);
    if (!Object.hasOwn(record, "$value")) fail(`Missing $value for ${element.local}`);
    const attrs = record.$attributes === undefined ? {} : object(record.$attributes);
    start += encodeAttributes(type.attributes, attrs, types);
    const formatted = formatPrimitive(base, record.$value);
    if (element.fixed !== undefined)
      checkFixed(base, element.fixed, parsePrimitive(base.primitive, formatted), element.local);
    return `${start}>${escapeXml(formatted)}</${name}>`;
  }
  const record = object(value);
  known(record, [
    ...type.elements.map((e) => e.local),
    ...(type.attributes.length ? ["$attributes"] : []),
    ...(type.any ? ["$any"] : []),
  ]);
  const attrs = record.$attributes === undefined ? {} : object(record.$attributes);
  start += encodeAttributes(type.attributes, attrs, types);
  let content = "";
  if (type.compositor === "choice") {
    let chosen = 0;
    for (const e of type.elements) {
      if (!Object.hasOwn(record, e.local) || record[e.local] === undefined) continue;
      const v = record[e.local];
      const values = repeated(e) ? (Array.isArray(v) ? v : fail(`Expected array ${e.local}`)) : [v];
      if (values.length === 0) continue;
      checkCount(e, values.length);
      chosen++;
      if (chosen > 1) fail("Multiple choice branches supplied");
      for (const item of values) content += encodeElement(e, item, types, depth + 1);
    }
    const allowEmpty = type.elements.length === 0 || type.elements.some((e) => e.min === 0);
    if (chosen === 0 && !allowEmpty) fail("Expected one choice branch");
  } else {
    const members = choiceMembers(type);
    const present = new Set<string>();
    // Elements a decoder could still match after the last one written.
    let open: Element[] = [];
    for (const e of type.elements) {
      const v = Object.hasOwn(record, e.local) ? record[e.local] : undefined;
      const optionalMember = v === undefined && members.has(e.local);
      const values = repeated(e)
        ? Array.isArray(v)
          ? v
          : optionalMember
            ? []
            : fail(`Expected array ${e.local}`)
        : v === undefined
          ? []
          : [v];
      if (values.length) {
        present.add(e.local);
        open = [];
      }
      if (e.max === "unbounded" || values.length < e.max) open.push(e);
      if (values.length || !members.has(e.local)) checkCount(e, values.length);
      for (const item of values) content += encodeElement(e, item, types, depth + 1);
    }
    checkChoices(type, present);
    if (type.any) {
      content += encodeWildcard(type.any, record.$any, depth + 1);
      const first = (record.$any as readonly Element[])[0];
      if (first && open.some((e) => matches(e, first)))
        fail(`Wildcard content cannot start with declared element ${first.local}`);
    }
  }
  return `${start}>${content}</${name}>`;
}

export function decodeElement(element: Element, node: XmlNode, types: Types, depth = 0): unknown {
  if (depth > 128) fail("Value nesting limit exceeded");
  if (!matches(element, node)) fail(`Expected ${expanded(element)}`);
  const type = typeAt(types, element.type);
  const dynamic = attr(node, "type", XSI);
  if (dynamic && expanded(qname(node, dynamic)) !== element.type) fail("Unsupported xsi:type");
  const attributes = node.attributes.filter(
    (a) =>
      !(
        a.namespace === XSI &&
        ["nil", "type", "schemaLocation", "noNamespaceSchemaLocation"].includes(a.local)
      ),
  );
  const expected = type.kind === "complex" || type.kind === "simpleContent" ? type.attributes : [];
  if (attributes.some((a) => !expected.some((e) => matches(a, e))))
    fail("Unexpected XML attribute");
  const nil = attr(node, "nil", XSI);
  if (nil !== undefined && !["true", "false", "1", "0"].includes(nil)) fail("Invalid xsi:nil");
  if (nil === "true" || nil === "1") {
    if (!element.nillable || node.children.length || node.text.length || attributes.length)
      fail("Invalid nil element");
    return null;
  }
  if (type.kind === "primitive") {
    if (node.children.length) fail("Unexpected element in primitive value");
    return decodeScalarElement(element, type, node.text);
  }
  if (type.kind === "simpleContent") {
    if (node.children.length) fail("Unexpected element in simpleContent value");
    const base = typeAt(types, type.base);
    if (base.kind !== "primitive") fail("simpleContent base must be primitive");
    const result: Record<string, unknown> = Object.create(null);
    result.$value = decodeScalarElement(element, base, node.text);
    if (type.attributes.length) {
      const attrs = decodeAttributes(type.attributes, attributes, types);
      if (Object.keys(attrs).length > 0) result.$attributes = attrs;
    }
    return result;
  }
  if (node.text.trim()) fail("Unexpected mixed content");
  const value: Record<string, unknown> = Object.create(null);
  if (type.attributes.length) {
    value.$attributes = decodeAttributes(type.attributes, attributes, types);
  }
  if (type.compositor === "choice") {
    const allowEmpty = type.elements.length === 0 || type.elements.some((e) => e.min === 0);
    if (node.children.length === 0) {
      if (!allowEmpty) fail("Expected one choice branch");
    } else {
      const first = node.children[0]!;
      const branch = type.elements.find((e) => matches(e, first));
      if (!branch) fail("Unexpected element in choice");
      const values: unknown[] = [];
      for (const child of node.children) {
        if (!matches(branch, child)) fail("Multiple choice branches or unexpected element");
        values.push(decodeElement(branch, child, types, depth + 1));
      }
      checkCount(branch, values.length);
      value[branch.local] = repeated(branch) ? values : values[0];
    }
  } else if (type.compositor === "all") {
    const seen = new Set<string>();
    for (const child of node.children) {
      const e = type.elements.find((el) => matches(el, child));
      if (!e) fail("Unexpected element in all compositor");
      if (seen.has(e.local)) fail(`Duplicate element ${e.local} in all compositor`);
      seen.add(e.local);
      value[e.local] = decodeElement(e, child, types, depth + 1);
    }
    for (const e of type.elements) {
      if (!seen.has(e.local)) {
        if (e.min > 0) fail(`Missing required element ${e.local}`);
        if (e.default !== undefined) value[e.local] = decodeDefaultElement(e, types);
      }
    }
  } else {
    let cursor = 0;
    const members = choiceMembers(type);
    const present = new Set<string>();
    // Particles occur at most once, so any permitted content follows document order.
    for (const e of type.elements) {
      const values: unknown[] = [];
      // Declared elements take priority, up to maxOccurs; a wildcard receives the rest.
      while (
        node.children[cursor] &&
        matches(e, node.children[cursor]!) &&
        !(type.any && values.length === e.max)
      )
        values.push(decodeElement(e, node.children[cursor++]!, types, depth + 1));
      if (values.length) present.add(e.local);
      else if (members.has(e.local)) continue;
      checkCount(e, values.length);
      if (repeated(e)) value[e.local] = values;
      else if (values.length) value[e.local] = values[0];
      else if (e.default !== undefined) value[e.local] = decodeDefaultElement(e, types);
    }
    if (type.any) {
      const rest = node.children.slice(cursor);
      checkWildcard(type.any, rest);
      value.$any = rest.map(fromXmlNode);
    } else if (cursor !== node.children.length) fail("Unexpected element or sequence order");
    checkChoices(type, present);
  }
  return value;
}

/** Schema backed by the same validation rules as the XML codec, including recursive types. */
export function schemaFor<A>(element: Element, types: Types): Schema.Codec<A> {
  return Schema.declare(
    (value: unknown): value is A => {
      try {
        encodeElement(element, value, types);
        return true;
      } catch {
        return false;
      }
    },
    { identifier: expanded(element) },
  );
}
