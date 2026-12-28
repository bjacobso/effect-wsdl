import { ResolutionError, UnsupportedFeatureError } from "./errors.js";
import type { Document, SchemaDocument } from "./loader.js";
import {
  type Attribute,
  type Choice,
  type Contract,
  type Element,
  expanded,
  type Facets,
  type Fault,
  type Operation,
  type Port,
  type Primitive,
  type SoapHeader,
  type Type,
  type Wildcard,
} from "./model/index.js";
import { decodePrimitive, lexicalPrimitives, parsePrimitive } from "./runtime/codec.js";
import { attr, children, qname, SOAP, SOAP12, WSDL, type XmlNode, XSD } from "./xml.js";

const primitives = new Set<string>([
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
  "boolean",
  "byte",
  "short",
  "int",
  "unsignedByte",
  "unsignedShort",
  "unsignedInt",
  "integer",
  "nonPositiveInteger",
  "negativeInteger",
  "nonNegativeInteger",
  "positiveInteger",
  "long",
  "unsignedLong",
  "decimal",
  "float",
  "double",
  "date",
  "dateTime",
  "time",
  "duration",
  "gYear",
  "gYearMonth",
  "gMonthDay",
  "gDay",
  "gMonth",
  "base64Binary",
  "hexBinary",
]);
const whiteSpaceRank: Readonly<Record<"preserve" | "replace" | "collapse", number>> = {
  preserve: 0,
  replace: 1,
  collapse: 2,
};
const defaultWhiteSpace = (p: Primitive): "preserve" | "replace" | "collapse" =>
  p === "string" ? "preserve" : p === "normalizedString" ? "replace" : "collapse";
function unsupported(node: XmlNode, message: string): never {
  throw new UnsupportedFeatureError({ message, location: node.location });
}
function invalid(node: XmlNode, message: string): never {
  throw new ResolutionError({ message, location: node.location });
}
const required = (node: XmlNode, name: string): string => {
  const value = attr(node, name) ?? invalid(node, `Missing ${name} on ${node.local}`);
  if (
    name === "name" &&
    // oxlint-disable-next-line eslint/no-misleading-character-class -- XML names permit individual combining code points after the first character.
    !/^[_\p{L}][_\p{L}\p{N}.\-\u00B7\u0300-\u036F\u203F-\u2040]*$/u.test(value)
  )
    invalid(node, "Invalid XML local name");
  return value;
};
function one(node: XmlNode, ns: string, name: string): XmlNode {
  const matches = children(node, ns, name);
  return matches.length === 1 ? matches[0]! : invalid(node, `Expected exactly one ${name}`);
}
function allowed(node: XmlNode, ns: string, names: readonly string[]) {
  for (const child of node.children) {
    if (child.namespace === ns && !names.includes(child.local))
      unsupported(child, `Unsupported ${child.local}`);
    if (
      child.namespace !== ns &&
      (ns === XSD ||
        attr(child, "required", WSDL) === "true" ||
        attr(child, "required", WSDL) === "1" ||
        child.namespace.includes("policy"))
    )
      unsupported(child, `Unsupported extension ${expanded(child)}`);
  }
}
function rejectAttributes(node: XmlNode, names: readonly string[]) {
  for (const name of names)
    if (attr(node, name) !== undefined) unsupported(node, `Unsupported ${name}`);
}
const booleanAttr = (node: XmlNode, name: string): boolean => {
  const v = attr(node, name);
  if (v === undefined || v === "false" || v === "0") return false;
  if (v === "true" || v === "1") return true;
  return invalid(node, `Invalid boolean ${name}`);
};
const extractDoc = (node: XmlNode): string | undefined => {
  const docs: string[] = [];
  for (const ann of children(node, XSD, "annotation")) {
    for (const doc of children(ann, XSD, "documentation")) {
      const text = doc.text.trim();
      if (text) docs.push(text);
    }
  }
  return docs.length ? docs.join("\n") : undefined;
};
const extractWsdlDoc = (node: XmlNode): string | undefined => {
  const docs: string[] = [];
  for (const doc of children(node, WSDL, "documentation")) {
    const text = doc.text.trim();
    if (text) docs.push(text);
  }
  return docs.length ? docs.join("\n") : undefined;
};
const facetNames = [
  "enumeration",
  "length",
  "minLength",
  "maxLength",
  "pattern",
  "whiteSpace",
  "minInclusive",
  "maxInclusive",
  "minExclusive",
  "maxExclusive",
  "totalDigits",
  "fractionDigits",
] as const;
type Compositor = "sequence" | "choice" | "all";
type Alternative = Choice["alternatives"][number];
interface Content {
  readonly elements: readonly Element[];
  readonly compositor?: Compositor;
  readonly choices?: readonly Choice[];
  readonly any?: Wildcard;
}
/** Bounds the unions emitted for one type; TypeScript multiplies independent choices. */
const MAX_CHOICE_COMBINATIONS = 256;
interface Definition {
  readonly node: XmlNode;
  readonly schema: SchemaDocument;
}

export function compile(
  documents: readonly Document[],
  schemas: readonly SchemaDocument[],
): Contract {
  const types: Record<string, Type> = Object.create(null);
  const typeDefs = new Map<string, Definition>();
  const elementDefs = new Map<string, Definition>();
  const attributeDefs = new Map<string, Definition>();
  const messages = new Map<string, XmlNode>();
  const bindings = new Map<string, XmlNode>();
  const portTypes = new Map<string, XmlNode>();
  const services: { node: XmlNode; namespace: string }[] = [];
  const insert = <A>(map: Map<string, A>, key: string, value: A, node: XmlNode) => {
    if (map.has(key)) invalid(node, `Conflicting declaration ${key}`);
    map.set(key, value);
  };
  for (const schema of schemas) {
    for (const node of schema.node.children) {
      if (node.namespace !== XSD) continue;
      const name = attr(node, "name");
      if (!name) continue;
      const id = expanded({ namespace: schema.namespace, local: name });
      if (node.local === "complexType" || node.local === "simpleType")
        insert(typeDefs, id, { node, schema }, node);
      if (node.local === "element") insert(elementDefs, id, { node, schema }, node);
      if (node.local === "attribute") insert(attributeDefs, id, { node, schema }, node);
    }
  }
  for (const { root } of documents) {
    if (root.namespace !== WSDL) continue;
    const namespace = attr(root, "targetNamespace") ?? "";
    for (const node of root.children) {
      if (node.namespace !== WSDL) continue;
      const name = attr(node, "name");
      if (!name) continue;
      const id = expanded({ namespace, local: name });
      if (node.local === "message") insert(messages, id, node, node);
      if (node.local === "binding") insert(bindings, id, node, node);
      if (node.local === "portType") insert(portTypes, id, node, node);
      if (node.local === "service") services.push({ node, namespace });
    }
  }
  const refId = (node: XmlNode, value: string, schema?: SchemaDocument): string => {
    const name = qname(node, value);
    // Chameleon schemas adopt references to their previously absent namespace.
    return expanded(
      !name.namespace && schema && !attr(schema.node, "targetNamespace")
        ? { ...name, namespace: schema.namespace }
        : name,
    );
  };
  const resolving = new Set<string>();
  // Operations share types. Replaying the first failure keeps diagnostics specific and prevents
  // a later operation from accepting a type whose definition was only partially resolved.
  const failed = new Map<string, unknown>();
  const define = (id: string, node: XmlNode, schema: SchemaDocument): void => {
    if (failed.has(id)) throw failed.get(id);
    resolving.add(id);
    try {
      types[id] = buildType(node, schema, id);
    } catch (e) {
      failed.set(id, e);
      throw e;
    } finally {
      resolving.delete(id);
    }
  };
  const deriving = new Set<string>();
  const ensureType = (id: string, origin: XmlNode): string => {
    if (types[id] || resolving.has(id)) return id;
    if (id.startsWith(`{${XSD}}`)) {
      const primitive = id.slice(XSD.length + 2);
      if (!primitives.has(primitive)) unsupported(origin, `Unsupported XSD datatype ${primitive}`);
      types[id] = { kind: "primitive", primitive: primitive as Primitive };
      return id;
    }
    const def = typeDefs.get(id);
    if (!def) return invalid(origin, `Unknown type ${id}`);
    define(id, def.node, def.schema);
    return id;
  };
  const resolveBase = (baseId: string, ownerId: string, derivation: XmlNode): Type => {
    if (baseId === ownerId || deriving.has(baseId))
      return invalid(derivation, `Circular base type derivation ${baseId}`);
    deriving.add(ownerId);
    try {
      ensureType(baseId, derivation);
    } finally {
      deriving.delete(ownerId);
    }
    const baseType = types[baseId];
    if (!baseType) return invalid(derivation, `Circular type reference involving base ${baseId}`);
    return baseType;
  };
  const validateDefaultOrFixed = (
    node: XmlNode,
    typeId: string,
    defVal: string | undefined,
    fixedVal: string | undefined,
  ): void => {
    if (defVal !== undefined && fixedVal !== undefined)
      invalid(node, "Cannot specify both default and fixed");
    const val = fixedVal ?? defVal;
    if (val === undefined) return;
    const t = types[typeId];
    const scalar =
      t?.kind === "primitive" ? t : t?.kind === "simpleContent" ? types[t.base] : undefined;
    if (scalar?.kind !== "primitive")
      unsupported(node, "default/fixed is only supported on simple or simpleContent types");
    try {
      decodePrimitive(scalar, val);
    } catch {
      invalid(node, `Invalid ${fixedVal !== undefined ? "fixed" : "default"} value`);
    }
  };
  const typeFor = (node: XmlNode, schema: SchemaDocument, id: string): string => {
    const named = attr(node, "type");
    const inline = node.children.filter(
      (c) => c.namespace === XSD && (c.local === "complexType" || c.local === "simpleType"),
    );
    if ((named && inline.length) || inline.length > 1)
      invalid(node, "Conflicting type definitions");
    if (named) return ensureType(refId(node, named, schema), node);
    if (inline.length === 1) {
      if (!types[id] && !resolving.has(id)) define(id, inline[0]!, schema);
      return id;
    }
    return unsupported(node, "Explicit supported type required; implicit anyType is unsupported");
  };
  const occurs = (node: XmlNode): { readonly min: number; readonly max: number | "unbounded" } => {
    const count = (name: string, fallback: number): number => {
      const v = attr(node, name);
      if (v === undefined) return fallback;
      if (!/^\d+$/.test(v) || !Number.isSafeInteger(Number(v)))
        return invalid(node, `Invalid ${name}`);
      return Number(v);
    };
    const min = count("minOccurs", 1);
    const max = attr(node, "maxOccurs") === "unbounded" ? "unbounded" : count("maxOccurs", 1);
    if (max !== "unbounded" && (max < min || max === 0))
      unsupported(node, "Invalid or zero occurrence range");
    return { min, max };
  };
  const wildcard = (node: XmlNode, schema: SchemaDocument): Wildcard => {
    allowed(node, XSD, ["annotation"]);
    const process = attr(node, "processContents") ?? "strict";
    if (!["lax", "skip", "strict"].includes(process)) invalid(node, "Invalid processContents");
    if (process === "strict")
      unsupported(
        node,
        'xs:any with processContents="strict" (the default) is unsupported, because its content would not be validated',
      );
    // Not the attribute: a chameleon include takes the namespace of its includer.
    const target = schema.namespace;
    const tokens = (attr(node, "namespace") ?? "##any").trim().split(/\s+/);
    const single = tokens.length === 1 ? tokens[0] : undefined;
    const uris = tokens
      .filter((t) => t !== "")
      .map((t) => (t === "##targetNamespace" ? target : t === "##local" ? "" : t));
    if (single !== "##any" && single !== "##other" && uris.some((u) => u.startsWith("##")))
      invalid(node, "Invalid wildcard namespace constraint");
    return {
      ...occurs(node),
      namespace:
        single === "##any"
          ? "##any"
          : single === "##other"
            ? { other: target }
            : [...new Set(uris)],
    };
  };
  const element = (node: XmlNode, schema: SchemaDocument, id: string, global = false): Element => {
    allowed(node, XSD, ["annotation", "simpleType", "complexType"]);
    if (global) rejectAttributes(node, ["ref", "minOccurs", "maxOccurs", "form"]);
    rejectAttributes(node, ["substitutionGroup", "abstract", "block", "final"]);
    const { min, max } = occurs(node);
    const defVal = attr(node, "default");
    const fixedVal = attr(node, "fixed");
    if (defVal !== undefined && fixedVal !== undefined)
      invalid(node, "Cannot specify both default and fixed");
    const documentation = extractDoc(node);
    const ref = attr(node, "ref");
    if (ref) {
      if (
        attr(node, "name") ||
        attr(node, "type") ||
        node.children.some((c) => c.local !== "annotation") ||
        attr(node, "nillable") ||
        attr(node, "form")
      )
        invalid(node, "Element ref cannot redefine its declaration");
      const key = refId(node, ref, schema);
      const def = elementDefs.get(key);
      if (!def) return invalid(node, `Unknown element ${key}`);
      const base = element(def.node, def.schema, `${key}#type`, true);
      if (
        base.fixed !== undefined &&
        (defVal !== undefined || (fixedVal !== undefined && fixedVal !== base.fixed))
      )
        invalid(node, "Element ref conflicts with global fixed value");
      if (defVal !== undefined || fixedVal !== undefined)
        validateDefaultOrFixed(node, base.type, defVal, fixedVal);
      return {
        ...base,
        min,
        max,
        ...(defVal !== undefined ? { default: defVal } : {}),
        ...(fixedVal !== undefined ? { fixed: fixedVal } : {}),
        ...(documentation ? { documentation } : {}),
      };
    }
    const local = required(node, "name");
    const form = attr(node, "form") ?? attr(schema.node, "elementFormDefault") ?? "unqualified";
    if (form !== "qualified" && form !== "unqualified") invalid(node, "Invalid element form");
    const type = typeFor(node, schema, id);
    validateDefaultOrFixed(node, type, defVal, fixedVal);
    return {
      namespace: global || form === "qualified" ? schema.namespace : "",
      local,
      type,
      min,
      max,
      nillable: booleanAttr(node, "nillable"),
      ...(defVal !== undefined ? { default: defVal } : {}),
      ...(fixedVal !== undefined ? { fixed: fixedVal } : {}),
      ...(documentation ? { documentation } : {}),
    };
  };
  const resolveAttribute = (
    node: XmlNode,
    schema: SchemaDocument,
    id: string,
    global = false,
  ): { attr?: Attribute; prohibited?: { namespace: string; local: string } } => {
    allowed(node, XSD, ["annotation", "simpleType"]);
    if (global) rejectAttributes(node, ["ref", "use", "form"]);
    const use = attr(node, "use") ?? "optional";
    if (use !== "optional" && use !== "required" && use !== "prohibited")
      unsupported(node, "Unsupported attribute use");
    const defVal = attr(node, "default");
    const fixedVal = attr(node, "fixed");
    if (defVal !== undefined && fixedVal !== undefined)
      invalid(node, "Cannot specify both default and fixed");
    if (defVal !== undefined && use !== "optional")
      invalid(node, "Attribute with default must have use='optional'");
    const documentation = extractDoc(node);
    const ref = attr(node, "ref");
    if (ref) {
      if (
        attr(node, "name") ||
        attr(node, "type") ||
        attr(node, "form") ||
        node.children.some((c) => c.local !== "annotation")
      )
        invalid(node, "Attribute ref cannot redefine its declaration");
      const key = refId(node, ref, schema);
      const def = attributeDefs.get(key);
      if (!def) return invalid(node, `Unknown attribute ${key}`);
      const base = resolveAttribute(def.node, def.schema, `${key}#type`, true).attr!;
      if (use === "prohibited")
        return { prohibited: { namespace: base.namespace, local: base.local } };
      if (
        base.fixed !== undefined &&
        (defVal !== undefined || (fixedVal !== undefined && fixedVal !== base.fixed))
      )
        invalid(node, "Attribute ref conflicts with global fixed value");
      if (defVal !== undefined || fixedVal !== undefined)
        validateDefaultOrFixed(node, base.type, defVal, fixedVal);
      return {
        attr: {
          ...base,
          required: use === "required",
          ...(defVal !== undefined ? { default: defVal } : {}),
          ...(fixedVal !== undefined ? { fixed: fixedVal } : {}),
          ...(documentation ? { documentation } : {}),
        },
      };
    }
    const local = required(node, "name");
    const form = attr(node, "form") ?? attr(schema.node, "attributeFormDefault") ?? "unqualified";
    if (form !== "qualified" && form !== "unqualified") invalid(node, "Invalid attribute form");
    const namespace = global || form === "qualified" ? schema.namespace : "";
    if (use === "prohibited") return { prohibited: { namespace, local } };
    const type = typeFor(node, schema, id);
    if (types[type]?.kind !== "primitive") unsupported(node, "Attribute type must be primitive");
    validateDefaultOrFixed(node, type, defVal, fixedVal);
    return {
      attr: {
        namespace,
        local,
        type,
        required: use === "required",
        ...(defVal !== undefined ? { default: defVal } : {}),
        ...(fixedVal !== undefined ? { fixed: fixedVal } : {}),
        ...(documentation ? { documentation } : {}),
      },
    };
  };
  const mergeAttributes = (
    baseAttrs: readonly Attribute[],
    attrNodes: readonly XmlNode[],
    schema: SchemaDocument,
    idPrefix: string,
    isRestriction: boolean,
    ownerNode: XmlNode,
  ): Attribute[] => {
    const merged = [...baseAttrs];
    for (const [i, n] of attrNodes.entries()) {
      const res = resolveAttribute(n, schema, `${idPrefix}/attribute/${i}`);
      if (res.prohibited) {
        const idx = merged.findIndex(
          (a) => a.namespace === res.prohibited!.namespace && a.local === res.prohibited!.local,
        );
        if (idx >= 0) {
          if (merged[idx]!.required)
            invalid(n, `Cannot prohibit required attribute ${res.prohibited.local}`);
          merged.splice(idx, 1);
        }
        continue;
      }
      const a = res.attr!;
      const idx = merged.findIndex((m) => m.namespace === a.namespace && m.local === a.local);
      if (idx >= 0) {
        if (isRestriction && merged[idx]!.required && !a.required)
          invalid(n, `Restriction cannot make required attribute ${a.local} optional`);
        merged[idx] = a;
      } else {
        if (isRestriction) invalid(n, `Restriction cannot add new attribute ${a.local}`);
        merged.push(a);
      }
    }
    if (new Set(merged.map((a) => a.local)).size !== merged.length)
      unsupported(ownerNode, "Ambiguous attribute property names");
    return merged;
  };
  const restrictPrimitive = (
    t: Extract<Type, { kind: "primitive" }>,
    restriction: XmlNode,
    ownerNode: XmlNode,
    documentation?: string,
  ): Extract<Type, { kind: "primitive" }> => {
    const rawEnum = children(restriction, XSD, "enumeration").map((n) => required(n, "value"));
    if (rawEnum.length && t.enumeration && rawEnum.some((v) => !t.enumeration?.includes(v)))
      return invalid(ownerNode, "Enumeration widens its base restriction");
    const enumeration = rawEnum.length ? rawEnum : t.enumeration;
    const singleFacet = (name: string): XmlNode | undefined => {
      const matches = children(restriction, XSD, name);
      if (matches.length > 1) invalid(matches[1]!, `Duplicate ${name} facet`);
      return matches[0];
    };
    const nonNegInt = (n: XmlNode, name: string, min = 0): number => {
      const raw = required(n, "value");
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < min)
        invalid(n, `Invalid ${name} facet`);
      return Number(raw);
    };
    const baseFacets = t.facets;
    const next: {
      length?: number;
      minLength?: number;
      maxLength?: number;
      pattern?: readonly string[];
      whiteSpace?: "preserve" | "replace" | "collapse";
      minInclusive?: string;
      maxInclusive?: string;
      minExclusive?: string;
      maxExclusive?: string;
      totalDigits?: number;
      fractionDigits?: number;
    } = { ...baseFacets };
    const lengthNode = singleFacet("length");
    if (lengthNode) {
      const v = nonNegInt(lengthNode, "length");
      if (next.length !== undefined && next.length !== v)
        invalid(lengthNode, "length facet conflicts with base restriction");
      next.length = v;
    }
    const minLengthNode = singleFacet("minLength");
    if (minLengthNode) {
      const v = nonNegInt(minLengthNode, "minLength");
      if (next.minLength !== undefined && v < next.minLength)
        invalid(minLengthNode, "minLength widens base restriction");
      next.minLength = v;
    }
    const maxLengthNode = singleFacet("maxLength");
    if (maxLengthNode) {
      const v = nonNegInt(maxLengthNode, "maxLength");
      if (next.maxLength !== undefined && v > next.maxLength)
        invalid(maxLengthNode, "maxLength widens base restriction");
      next.maxLength = v;
    }
    if (
      next.minLength !== undefined &&
      next.maxLength !== undefined &&
      next.minLength > next.maxLength
    )
      invalid(ownerNode, "minLength exceeds maxLength");
    const totalDigitsNode = singleFacet("totalDigits");
    if (totalDigitsNode) {
      const v = nonNegInt(totalDigitsNode, "totalDigits", 1);
      if (next.totalDigits !== undefined && v > next.totalDigits)
        invalid(totalDigitsNode, "totalDigits widens base restriction");
      next.totalDigits = v;
    }
    const fractionDigitsNode = singleFacet("fractionDigits");
    if (fractionDigitsNode) {
      const v = nonNegInt(fractionDigitsNode, "fractionDigits", 0);
      if (next.fractionDigits !== undefined && v > next.fractionDigits)
        invalid(fractionDigitsNode, "fractionDigits widens base restriction");
      next.fractionDigits = v;
    }
    const wsNode = singleFacet("whiteSpace");
    if (wsNode) {
      const raw = required(wsNode, "value");
      if (raw !== "preserve" && raw !== "replace" && raw !== "collapse")
        return invalid(wsNode, "Invalid whiteSpace facet");
      const baseWs = baseFacets?.whiteSpace ?? defaultWhiteSpace(t.primitive);
      if (whiteSpaceRank[raw] < whiteSpaceRank[baseWs])
        return invalid(wsNode, "whiteSpace widens base restriction");
      next.whiteSpace = raw;
    }
    const patternNodes = children(restriction, XSD, "pattern");
    if (patternNodes.length) {
      if (!lexicalPrimitives.has(t.primitive))
        return unsupported(
          patternNodes[0]!,
          "Pattern facet is only supported on lexical-preserving datatypes",
        );
      const parts = patternNodes.map((n) => {
        const p = required(n, "value");
        try {
          new RegExp(`^(?:${p})$`);
        } catch {
          invalid(n, "Invalid pattern facet");
        }
        return p;
      });
      const combined = parts.length === 1 ? parts[0]! : parts.map((p) => `(?:${p})`).join("|");
      next.pattern = [...(baseFacets?.pattern ?? []), combined];
    }
    const boundNode = (
      name: "minInclusive" | "maxInclusive" | "minExclusive" | "maxExclusive",
    ): string | undefined => {
      const n = singleFacet(name);
      if (!n) return undefined;
      const v = required(n, "value");
      try {
        parsePrimitive(t.primitive, v);
      } catch {
        invalid(n, `Invalid ${name} facet value`);
      }
      return v;
    };
    const minInc = boundNode("minInclusive");
    const minExc = boundNode("minExclusive");
    const maxInc = boundNode("maxInclusive");
    const maxExc = boundNode("maxExclusive");
    if (minInc !== undefined && minExc !== undefined)
      invalid(ownerNode, "Cannot specify both minInclusive and minExclusive");
    if (maxInc !== undefined && maxExc !== undefined)
      invalid(ownerNode, "Cannot specify both maxInclusive and maxExclusive");
    if (minInc !== undefined) {
      next.minInclusive = minInc;
      delete next.minExclusive;
    }
    if (minExc !== undefined) {
      next.minExclusive = minExc;
      delete next.minInclusive;
    }
    if (maxInc !== undefined) {
      next.maxInclusive = maxInc;
      delete next.maxExclusive;
    }
    if (maxExc !== undefined) {
      next.maxExclusive = maxExc;
      delete next.maxInclusive;
    }
    const facets: Facets | undefined = Object.keys(next).length ? next : undefined;
    return {
      kind: "primitive",
      primitive: t.primitive,
      ...(enumeration ? { enumeration } : {}),
      ...(facets ? { facets } : {}),
      ...(documentation ? { documentation } : {}),
    };
  };
  const checkOccurs = (node: XmlNode): { readonly optional: boolean } => {
    const min = attr(node, "minOccurs") ?? "1";
    const max = attr(node, "maxOccurs") ?? "1";
    if (node.local === "sequence") {
      if (min !== "1" || max !== "1")
        unsupported(node, "Sequence occurrence constraints are unsupported");
      return { optional: false };
    }
    if (max !== "1") unsupported(node, "Repeated choice compositor is unsupported");
    if (min !== "0" && min !== "1")
      unsupported(node, "Choice occurrence constraints are unsupported");
    return { optional: min === "0" };
  };
  /** Combines independent particles; every pairing of their alternatives is permitted. */
  const product = (
    left: readonly Alternative[],
    right: readonly Alternative[],
    node: XmlNode,
  ): readonly Alternative[] => {
    if (left.length * right.length > MAX_CHOICE_COMBINATIONS)
      unsupported(node, `Choices permit more than ${MAX_CHOICE_COMBINATIONS} element combinations`);
    return left.flatMap((l) =>
      right.map((r) => ({
        required: [...l.required, ...r.required],
        optional: [...l.optional, ...r.optional],
      })),
    );
  };
  const alternativeFor = (e: Element): Alternative =>
    e.min === 0 ? { required: [], optional: [e.local] } : { required: [e.local], optional: [] };
  const rejectAnyInChoice = (node: XmlNode): void => {
    const any = children(node, XSD, "any")[0];
    if (any) unsupported(any, "xs:any inside xs:choice is unsupported");
  };
  /** Flattens nested sequences and choices, collecting elements in document order. */
  const collectSequence = (
    root: XmlNode,
    schema: SchemaDocument,
    id: string,
  ): { elements: Element[]; choices: Choice[]; any?: Wildcard } => {
    const elements: Element[] = [];
    let any: Wildcard | undefined;
    const choices: Choice[] = [];
    const add = (node: XmlNode): Element => {
      const e = element(node, schema, `${id}/element/${elements.length}`);
      elements.push(e);
      return e;
    };
    const expand = (node: XmlNode): readonly Alternative[] => {
      if (node.local === "element") return [alternativeFor(add(node))];
      rejectAnyInChoice(node);
      allowed(node, XSD, ["annotation", "element", "sequence", "choice"]);
      const { optional } = checkOccurs(node);
      const particles = node.children.filter(
        (c) => c.namespace === XSD && c.local !== "annotation",
      );
      if (node.local === "sequence")
        return particles.reduce<readonly Alternative[]>(
          (all, child) => product(all, expand(child), child),
          [{ required: [], optional: [] }],
        );
      const branches = particles.flatMap(expand);
      if (optional && !branches.some((b) => !b.required.length))
        branches.push({ required: [], optional: [] });
      if (!branches.length) unsupported(node, "Empty choice is unsupported");
      return branches;
    };
    const visit = (seq: XmlNode): void => {
      allowed(seq, XSD, ["annotation", "element", "sequence", "choice", "any"]);
      checkOccurs(seq);
      for (const child of seq.children) {
        if (child.namespace !== XSD) continue;
        if (any && ["element", "choice", "any"].includes(child.local))
          unsupported(child, "xs:any must be the last particle of its content");
        if (child.local === "element") add(child);
        else if (child.local === "any") any = wildcard(child, schema);
        else if (child.local === "sequence") visit(child);
        else if (child.local === "choice") {
          const alternatives = expand(child);
          // One branch leaves nothing to choose: its members are ordinary sequence elements.
          if (alternatives.length > 1) choices.push({ alternatives });
        }
      }
    };
    if (root.local === "sequence") visit(root);
    else {
      const alternatives = expand(root);
      if (alternatives.length > 1) choices.push({ alternatives });
    }
    return { elements, choices, ...(any ? { any } : {}) };
  };
  const parseCompositor = (container: XmlNode, schema: SchemaDocument, id: string): Content => {
    const compositors = container.children.filter(
      (c) =>
        c.namespace === XSD &&
        (c.local === "sequence" || c.local === "choice" || c.local === "all"),
    );
    if (compositors.length > 1) invalid(container, "Multiple compositors are unsupported");
    const comp = compositors[0];
    if (!comp) return { elements: [] };
    let elemIndex = 0;
    if (
      comp.local === "sequence" ||
      (comp.local === "choice" &&
        comp.children.some(
          (c) => c.namespace === XSD && (c.local === "sequence" || c.local === "choice"),
        ))
    ) {
      const { elements, choices, any } = collectSequence(comp, schema, id);
      return { elements, ...(choices.length ? { choices } : {}), ...(any ? { any } : {}) };
    }
    if (comp.local === "choice") {
      rejectAnyInChoice(comp);
      allowed(comp, XSD, ["annotation", "element"]);
      const { optional } = checkOccurs(comp);
      const elements = children(comp, XSD, "element").map((n) => {
        const el = element(n, schema, `${id}/element/${elemIndex++}`);
        return optional ? { ...el, min: 0 } : el;
      });
      return { elements, compositor: "choice" };
    }
    allowed(comp, XSD, ["annotation", "element"]);
    const minStr = attr(comp, "minOccurs") ?? "1";
    const maxStr = attr(comp, "maxOccurs") ?? "1";
    if (maxStr !== "1" || (minStr !== "0" && minStr !== "1"))
      unsupported(comp, "All occurrence constraints are unsupported");
    const elements = children(comp, XSD, "element").map((n) => {
      const el = element(n, schema, `${id}/element/${elemIndex++}`);
      if (el.min > 1 || el.max !== 1)
        invalid(comp, `Element ${el.local} in xs:all must have minOccurs 0 or 1 and maxOccurs 1`);
      return minStr === "0" ? { ...el, min: 0 } : el;
    });
    return { elements, compositor: "all" };
  };
  const checkComplexElements = (
    elements: readonly Element[],
    ownerNode: XmlNode,
    choices: readonly Choice[] = [],
  ) => {
    if (choices.reduce((n, c) => n * c.alternatives.length, 1) > MAX_CHOICE_COMBINATIONS)
      unsupported(
        ownerNode,
        `Choices permit more than ${MAX_CHOICE_COMBINATIONS} element combinations`,
      );
    if (
      new Set(elements.map((e) => e.local)).size !== elements.length ||
      elements.some((e) => e.local === "$attributes" || e.local === "$any")
    )
      unsupported(ownerNode, "Ambiguous element property names");
  };
  const validateComplexRestriction = (
    base: Extract<Type, { kind: "complex" }>,
    restricted: readonly Element[],
    resCompositor: Compositor | undefined,
    derivation: XmlNode,
  ) => {
    const checkNarrowing = (baseEl: Element, resEl: Element) => {
      if (resEl.min < baseEl.min)
        invalid(derivation, `Restriction widens minOccurs on ${resEl.local}`);
      if (baseEl.max !== "unbounded" && (resEl.max === "unbounded" || resEl.max > baseEl.max))
        invalid(derivation, `Restriction widens maxOccurs on ${resEl.local}`);
      if (resEl.nillable && !baseEl.nillable)
        invalid(derivation, `Restriction widens nillable on ${resEl.local}`);
    };
    const baseComp = base.compositor ?? "sequence";
    const derivedComp = resCompositor ?? "sequence";
    if (baseComp === "sequence" && derivedComp === "sequence") {
      let cursor = 0;
      for (const resEl of restricted) {
        let matched = false;
        while (cursor < base.elements.length) {
          const baseEl = base.elements[cursor++]!;
          if (baseEl.namespace === resEl.namespace && baseEl.local === resEl.local) {
            checkNarrowing(baseEl, resEl);
            matched = true;
            break;
          }
          if (baseEl.min > 0)
            invalid(derivation, `Restriction omits required base element ${baseEl.local}`);
        }
        if (!matched) invalid(derivation, `Restriction introduces unknown element ${resEl.local}`);
      }
      while (cursor < base.elements.length) {
        const baseEl = base.elements[cursor++]!;
        if (baseEl.min > 0)
          invalid(derivation, `Restriction omits required base element ${baseEl.local}`);
      }
      return;
    }
    const baseByKey = new Map(base.elements.map((e) => [expanded(e), e]));
    const seen = new Set<string>();
    for (const resEl of restricted) {
      const key = expanded(resEl);
      const baseEl = baseByKey.get(key);
      if (!baseEl) invalid(derivation, `Restriction introduces unknown element ${resEl.local}`);
      checkNarrowing(baseEl, resEl);
      seen.add(key);
    }
    if (baseComp === "all") {
      for (const baseEl of base.elements) {
        if (!seen.has(expanded(baseEl)) && baseEl.min > 0)
          invalid(derivation, `Restriction omits required base element ${baseEl.local}`);
      }
    }
  };
  const buildType = (node: XmlNode, schema: SchemaDocument, id: string): Type => {
    allowed(schema.node, XSD, [
      "annotation",
      "import",
      "include",
      "element",
      "simpleType",
      "complexType",
      "attribute",
    ]);
    rejectAttributes(schema.node, ["blockDefault", "finalDefault"]);
    const documentation = extractDoc(node);
    if (node.local === "simpleType") {
      allowed(node, XSD, ["annotation", "restriction"]);
      const restriction = one(node, XSD, "restriction");
      allowed(restriction, XSD, ["annotation", ...facetNames]);
      const baseId = refId(restriction, required(restriction, "base"), schema);
      const baseType = resolveBase(baseId, id, restriction);
      if (baseType.kind !== "primitive")
        return unsupported(node, "Restriction requires a nonrecursive primitive base");
      return restrictPrimitive(baseType, restriction, node, documentation);
    }
    allowed(node, XSD, [
      "annotation",
      "simpleContent",
      "complexContent",
      "sequence",
      "choice",
      "all",
      "attribute",
    ]);
    rejectAttributes(node, ["abstract", "block", "final"]);
    if (booleanAttr(node, "mixed")) unsupported(node, "Mixed content is unsupported");
    const simpleContents = children(node, XSD, "simpleContent");
    const complexContents = children(node, XSD, "complexContent");
    if (simpleContents.length + complexContents.length > 1)
      invalid(node, "Conflicting content models on complexType");
    const sc = simpleContents[0];
    const cc = complexContents[0];
    if (
      (sc || cc) &&
      node.children.some(
        (c) => c.namespace === XSD && ["sequence", "choice", "all", "attribute"].includes(c.local),
      )
    )
      invalid(node, "Cannot mix simpleContent/complexContent with direct particles or attributes");
    if (sc) {
      allowed(sc, XSD, ["annotation", "extension", "restriction"]);
      const derivations = sc.children.filter(
        (c) => c.namespace === XSD && (c.local === "extension" || c.local === "restriction"),
      );
      if (derivations.length !== 1)
        return invalid(sc, "Expected exactly one extension or restriction in simpleContent");
      const derivation = derivations[0]!;
      const isRestriction = derivation.local === "restriction";
      allowed(
        derivation,
        XSD,
        isRestriction ? ["annotation", "attribute", ...facetNames] : ["annotation", "attribute"],
      );
      const baseId = refId(derivation, required(derivation, "base"), schema);
      const baseType = resolveBase(baseId, id, derivation);
      if (baseType.kind === "complex")
        return invalid(derivation, "simpleContent base must be a simple type or simpleContent");
      const basePrimitiveId = baseType.kind === "simpleContent" ? baseType.base : baseId;
      const basePrimitive = types[basePrimitiveId];
      if (basePrimitive?.kind !== "primitive")
        return invalid(derivation, "simpleContent base must resolve to a primitive type");
      const baseAttrs = baseType.kind === "simpleContent" ? baseType.attributes : [];
      let effectiveBase = basePrimitiveId;
      if (isRestriction) {
        const hasFacets = derivation.children.some(
          (c) => c.namespace === XSD && (facetNames as readonly string[]).includes(c.local),
        );
        if (hasFacets) {
          const restrictedId = `${id}#base`;
          types[restrictedId] = restrictPrimitive(basePrimitive, derivation, node);
          effectiveBase = restrictedId;
        }
      }
      const attributes = mergeAttributes(
        baseAttrs,
        children(derivation, XSD, "attribute"),
        schema,
        id,
        isRestriction,
        node,
      );
      const doc = documentation ?? extractDoc(sc) ?? extractDoc(derivation);
      return {
        kind: "simpleContent",
        base: effectiveBase,
        attributes,
        ...(doc ? { documentation: doc } : {}),
      };
    }
    if (cc) {
      if (booleanAttr(cc, "mixed")) unsupported(cc, "Mixed content is unsupported");
      allowed(cc, XSD, ["annotation", "extension", "restriction"]);
      const derivations = cc.children.filter(
        (c) => c.namespace === XSD && (c.local === "extension" || c.local === "restriction"),
      );
      if (derivations.length !== 1)
        return invalid(cc, "Expected exactly one extension or restriction in complexContent");
      const derivation = derivations[0]!;
      const isRestriction = derivation.local === "restriction";
      allowed(derivation, XSD, ["annotation", "sequence", "choice", "all", "attribute"]);
      const baseId = refId(derivation, required(derivation, "base"), schema);
      const baseType = resolveBase(baseId, id, derivation);
      if (baseType.kind !== "complex")
        return invalid(derivation, "complexContent base must be a complex type");
      const derived = parseCompositor(derivation, schema, id);
      let elements: readonly Element[];
      let compositor: Compositor | undefined;
      let choices: readonly Choice[] | undefined;
      const any = derived.any ?? baseType.any;
      if (isRestriction) {
        if (any) unsupported(derivation, "Restricting content with xs:any is unsupported");
        if (baseType.choices || derived.choices)
          unsupported(derivation, "Restricting content with nested choices is unsupported");
        validateComplexRestriction(baseType, derived.elements, derived.compositor, derivation);
        elements = derived.elements;
        compositor = derived.compositor;
      } else {
        const baseComp = baseType.compositor;
        const derivedComp = derived.compositor;
        if (baseType.any && (derived.elements.length || derived.any))
          unsupported(derivation, "Extending content that ends with xs:any is unsupported");
        if (baseType.elements.length === 0) {
          elements = derived.elements;
          compositor = derivedComp;
          choices = derived.choices;
        } else if (derived.elements.length === 0 && !derived.any) {
          elements = baseType.elements;
          compositor = baseComp;
          choices = baseType.choices;
        } else {
          if (baseComp === "all" || derivedComp === "all")
            unsupported(derivation, "Extending all with additional elements is unsupported");
          // An extension is a sequence of the base content followed by the added content.
          const nested = (content: Content): readonly Choice[] =>
            content.compositor === "choice" && content.elements.length > 1
              ? [{ alternatives: content.elements.map(alternativeFor) }]
              : (content.choices ?? []);
          elements = [...baseType.elements, ...derived.elements];
          compositor = undefined;
          const all = [...nested(baseType), ...nested(derived)];
          if (all.length) choices = all;
        }
      }
      checkComplexElements(elements, node, choices);
      const attributes = mergeAttributes(
        baseType.attributes,
        children(derivation, XSD, "attribute"),
        schema,
        id,
        isRestriction,
        node,
      );
      const doc = documentation ?? extractDoc(cc) ?? extractDoc(derivation);
      return {
        kind: "complex",
        elements,
        attributes,
        ...(compositor ? { compositor } : {}),
        ...(choices ? { choices } : {}),
        ...(any ? { any } : {}),
        ...(doc ? { documentation: doc } : {}),
      };
    }
    const { elements, compositor, choices, any } = parseCompositor(node, schema, id);
    checkComplexElements(elements, node, choices);
    const attributes = mergeAttributes(
      [],
      children(node, XSD, "attribute"),
      schema,
      id,
      false,
      node,
    );
    return {
      kind: "complex",
      elements,
      attributes,
      ...(compositor ? { compositor } : {}),
      ...(choices ? { choices } : {}),
      ...(any ? { any } : {}),
      ...(documentation ? { documentation } : {}),
    };
  };
  const get = (map: Map<string, XmlNode>, node: XmlNode, value: string): XmlNode => {
    const id = refId(node, value);
    return map.get(id) ?? invalid(node, `Unknown reference ${id}`);
  };
  const messageElement = (message: XmlNode, body?: XmlNode): Element => {
    allowed(message, WSDL, ["documentation", "part"]);
    const parts = children(message, WSDL, "part");
    for (const part of parts) required(part, "name");
    const selected = attr(body ?? message, "parts")
      ?.trim()
      .split(/\s+/);
    const chosen = selected ? parts.filter((p) => selected.includes(required(p, "name"))) : parts;
    if (chosen.length !== 1 || (selected && selected.length !== 1))
      return unsupported(message, "Exactly one element-based body part is required");
    const part = chosen[0]!;
    if (attr(part, "type")) unsupported(part, "Type-based message parts are unsupported");
    const id = refId(part, required(part, "element"));
    const def = elementDefs.get(id);
    if (!def) return invalid(part, `Unknown message element ${id}`);
    return element(def.node, def.schema, `${id}#type`, true);
  };
  const messagePartElement = (message: XmlNode, partName: string, origin: XmlNode): Element => {
    allowed(message, WSDL, ["documentation", "part"]);
    const parts = children(message, WSDL, "part");
    for (const part of parts) required(part, "name");
    const chosen = parts.filter((p) => required(p, "name") === partName);
    if (chosen.length !== 1) return invalid(origin, `Unknown message part ${partName}`);
    const part = chosen[0]!;
    if (attr(part, "type")) unsupported(part, "Type-based message parts are unsupported");
    const id = refId(part, required(part, "element"));
    const def = elementDefs.get(id);
    if (!def) return invalid(part, `Unknown message element ${id}`);
    return element(def.node, def.schema, `${id}#type`, true);
  };
  const ports: Port[] = [];
  for (const service of services)
    for (const port of children(service.node, WSDL, "port")) {
      const operations: Operation[] = [];
      const diagnostics: Port["diagnostics"][number][] = [];
      let endpoint = "";
      let endpointRequired = false;
      let soapVersion: "1.1" | "1.2" | undefined;
      const portDoc = extractWsdlDoc(port);
      try {
        for (const d of documents)
          if (d.root.namespace === WSDL)
            allowed(d.root, WSDL, [
              "documentation",
              "import",
              "types",
              "message",
              "portType",
              "binding",
              "service",
            ]);
        allowed(service.node, WSDL, ["documentation", "port"]);
        allowed(port, WSDL, ["documentation"]);
        const soap11Addr = children(port, SOAP, "address");
        const soap12Addr = children(port, SOAP12, "address");
        if (soap11Addr.length + soap12Addr.length !== 1)
          invalid(port, "Expected exactly one address");
        const soapNs = soap12Addr.length === 1 ? SOAP12 : SOAP;
        soapVersion = soapNs === SOAP12 ? "1.2" : "1.1";
        const address = (soap12Addr[0] ?? soap11Addr[0])!;
        endpoint = required(address, "location");
        if (!/^[a-z][a-z\d+.-]*:/i.test(endpoint)) {
          // Vendors publish placeholders such as a bare service name when the host is
          // customer-specific. Resolving one against the document URL would invent an endpoint.
          endpointRequired = true;
        } else {
          let url: URL;
          try {
            url = new URL(endpoint);
          } catch {
            return invalid(address, "Invalid SOAP endpoint URL");
          }
          if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
            unsupported(address, "SOAP endpoint must be HTTP(S) without credentials");
        }
        const binding = get(bindings, port, required(port, "binding"));
        allowed(binding, WSDL, ["documentation", "operation"]);
        const wire = one(binding, soapNs, "binding");
        const transport = attr(wire, "transport");
        if (
          transport !== "http://schemas.xmlsoap.org/soap/http" &&
          !(soapVersion === "1.2" && transport === "http://www.w3.org/2003/05/soap/bindings/HTTP/")
        )
          unsupported(wire, "Only SOAP HTTP transport is supported");
        const portType = get(portTypes, binding, required(binding, "type"));
        allowed(portType, WSDL, ["documentation", "operation"]);
        const checkOperation = (operation: Operation): void => {
          const checked = new Set<string>();
          const checkElement = (element: Element) => {
            const t = types[element.type];
            if (!t) {
              if (failed.has(element.type)) throw failed.get(element.type);
              return invalid(port, `Unresolved type ${element.type}`);
            }
            if (
              element.nillable &&
              (t.kind === "complex" || t.kind === "simpleContent") &&
              t.attributes.some((a) => a.required)
            )
              unsupported(
                port,
                "Nillable elements with required attributes cannot be represented as null",
              );
            if (checked.has(element.type)) return;
            checked.add(element.type);
            if (t.kind === "complex") for (const child of t.elements) checkElement(child);
          };
          checkElement(operation.input);
          if (operation.output) checkElement(operation.output);
          for (const fault of operation.faults) checkElement(fault.element);
          for (const header of operation.inputHeaders ?? []) checkElement(header.element);
          for (const header of operation.outputHeaders ?? []) checkElement(header.element);
        };
        const names = new Set<string>();
        const boundOperations = children(binding, WSDL, "operation");
        for (const op of boundOperations) {
          const name = required(op, "name");
          if (names.has(name)) unsupported(op, "Operation overloading is unsupported");
          names.add(name);
        }
        if (
          !boundOperations.length ||
          boundOperations.length !== children(portType, WSDL, "operation").length
        )
          unsupported(binding, "Binding must cover every operation");
        const resolveOperation = (op: XmlNode): Operation => {
          allowed(op, WSDL, ["documentation", "input", "output", "fault"]);
          const name = required(op, "name");
          const abstract = children(portType, WSDL, "operation").filter(
            (n) => attr(n, "name") === name,
          );
          if (abstract.length !== 1) unsupported(op, "Missing or overloaded portType operation");
          const abstractOp = abstract[0]!;
          allowed(abstractOp, WSDL, ["documentation", "input", "output", "fault"]);
          const io = abstractOp.children.filter(
            (n) => n.namespace === WSDL && ["input", "output"].includes(n.local),
          );
          const isRequestResponse =
            io.length === 2 && io[0]?.local === "input" && io[1]?.local === "output";
          const isOneWay = io.length === 1 && io[0]?.local === "input";
          if (!isRequestResponse && !isOneWay)
            unsupported(op, "Only request/response and one-way operations are supported");
          const wireOp = one(op, soapNs, "operation");
          if ((attr(wireOp, "style") ?? attr(wire, "style") ?? "document") !== "document")
            unsupported(wireOp, "Only document style is supported");
          if (soapVersion === "1.2" && attr(wireOp, "soapActionRequired") !== undefined)
            booleanAttr(wireOp, "soapActionRequired");
          // WS-I Basic Profile 1.1 R2745: an absent soapAction is sent like an empty one.
          const action = attr(wireOp, "soapAction") ?? "";
          const bindDirection = (
            direction: "input" | "output",
          ): { element: Element | undefined; headers: SoapHeader[] } => {
            const bound = one(op, WSDL, direction);
            if (
              bound.children.some(
                (n) =>
                  n.namespace !== WSDL &&
                  !(n.namespace === soapNs && (n.local === "body" || n.local === "header")),
              )
            )
              unsupported(bound, "Unsupported SOAP binding extension");
            const headers: SoapHeader[] = [];
            for (const headerNode of children(bound, soapNs, "header")) {
              for (const child of headerNode.children) {
                if (child.namespace === soapNs && child.local === "headerfault")
                  unsupported(child, "SOAP headerfault bindings are unsupported");
                unsupported(child, `Unsupported SOAP header child ${expanded(child)}`);
              }
              if (attr(headerNode, "use") !== "literal" || attr(headerNode, "encodingStyle"))
                unsupported(headerNode, "Only literal SOAP headers are supported");
              const headerMsg = get(messages, headerNode, required(headerNode, "message"));
              const headerEl = messagePartElement(
                headerMsg,
                required(headerNode, "part"),
                headerNode,
              );
              headers.push({ name: headerEl.local, element: headerEl });
            }
            const body = one(bound, soapNs, "body");
            if (attr(body, "use") !== "literal" || attr(body, "encodingStyle"))
              unsupported(body, "Only literal SOAP bodies are supported");
            const abstractIo = one(abstractOp, WSDL, direction);
            const message = get(messages, abstractIo, required(abstractIo, "message"));
            // WS-I Basic Profile 1.1 R2202/R2213: zero parts declare an empty SOAP Body.
            const empty =
              attr(body, "parts") === undefined
                ? !children(message, WSDL, "part").length
                : !attr(body, "parts")!.trim();
            if (empty && direction === "input")
              unsupported(message, "Requests with an empty SOAP Body are unsupported");
            return { element: empty ? undefined : messageElement(message, body), headers };
          };
          const boundInput = bindDirection("input");
          let boundOutput: ReturnType<typeof bindDirection> | undefined;
          const faults: Fault[] = [];
          if (isOneWay) {
            if (children(op, WSDL, "output").length > 0)
              invalid(op, "One-way binding operation must not declare output");
            if (
              children(abstractOp, WSDL, "fault").length > 0 ||
              children(op, WSDL, "fault").length > 0
            )
              invalid(op, "One-way operations cannot declare faults");
          } else {
            boundOutput = bindDirection("output");
            const declared = children(abstractOp, WSDL, "fault");
            const declaredNames = declared.map((f) => required(f, "name"));
            const bound = children(op, WSDL, "fault");
            const boundNames = new Set(bound.map((f) => required(f, "name")));
            if (
              boundNames.size !== bound.length ||
              new Set(declaredNames).size !== declaredNames.length
            )
              invalid(op, "Duplicate fault declarations or bindings");
            if (boundNames.has("UnknownFault") || declaredNames.includes("UnknownFault"))
              unsupported(op, "UnknownFault is reserved for generic runtime faults");
            const faultElement = (abs: XmlNode) =>
              messageElement(get(messages, abs, required(abs, "message")));
            for (const fault of bound) {
              const name = required(fault, "name");
              const wireFault = one(fault, soapNs, "fault");
              if (
                attr(wireFault, "use") !== "literal" ||
                attr(wireFault, "encodingStyle") ||
                required(wireFault, "name") !== name
              )
                unsupported(fault, "Only matching literal fault bindings are supported");
              const abs = declared[declaredNames.indexOf(name)];
              if (!abs) return invalid(fault, "Fault declaration not found");
              faults.push({ name, element: faultElement(abs) });
            }
            // WS-I Basic Profile 1.1 R2740 only recommends binding every known fault, and
            // R2742 permits unbound details on the wire, so keep the declaration.
            for (const [i, abs] of declared.entries())
              if (!boundNames.has(declaredNames[i]!))
                faults.push({ name: declaredNames[i]!, element: faultElement(abs), unbound: true });
            if (new Set(faults.map((f) => expanded(f.element))).size !== faults.length)
              unsupported(op, "Fault detail names must be unambiguous");
          }
          const opDoc = extractWsdlDoc(abstractOp) ?? extractWsdlDoc(op);
          const operation: Operation = {
            name,
            action,
            input: boundInput.element!,
            ...(boundOutput?.element ? { output: boundOutput.element } : {}),
            faults,
            ...(soapVersion === "1.2" ? { soapVersion: "1.2" as const } : {}),
            ...(isOneWay ? { oneWay: true } : {}),
            ...(boundInput.headers.length ? { inputHeaders: boundInput.headers } : {}),
            ...(boundOutput?.headers.length ? { outputHeaders: boundOutput.headers } : {}),
            ...(opDoc ? { documentation: opDoc } : {}),
          };
          checkOperation(operation);
          return operation;
        };
        for (const op of boundOperations) {
          try {
            operations.push(resolveOperation(op));
          } catch (e) {
            if (!(e instanceof ResolutionError || e instanceof UnsupportedFeatureError)) throw e;
            diagnostics.push({
              code: e._tag,
              message: e.message,
              location: e.location,
              operation: required(op, "name"),
            });
          }
        }
      } catch (e) {
        if (e instanceof ResolutionError || e instanceof UnsupportedFeatureError)
          diagnostics.push({ code: e._tag, message: e.message, location: e.location });
        else throw e;
      }
      ports.push({
        service: expanded({ namespace: service.namespace, local: required(service.node, "name") }),
        name: required(port, "name"),
        endpoint,
        ...(endpointRequired ? { endpointRequired: true as const } : {}),
        operations,
        diagnostics,
        ...(soapVersion === "1.2" ? { soapVersion: "1.2" as const } : {}),
        ...(portDoc ? { documentation: portDoc } : {}),
      });
    }
  if (!ports.length)
    throw new ResolutionError({
      message: "No WSDL service ports found",
      location: documents[0]!.root.location,
    });
  return { ports, types, sources: documents.map((d, i) => ({ id: `source-${i}`, hash: d.hash })) };
}

export const inspect = (contract: Contract) => ({
  version: 1,
  services: [...new Set(contract.ports.map((p) => p.service))].map((name) => ({
    name,
    ports: contract.ports
      .filter((p) => p.service === name)
      .map((p) => ({
        name: p.name,
        endpoint: p.endpoint,
        endpointRequired: p.endpointRequired === true,
        /** Every operation is supported. `operations` lists the supported ones either way. */
        supported: p.diagnostics.length === 0,
        operations: p.operations.map((o) => o.name),
        diagnostics: p.diagnostics,
      })),
  })),
});
