import { Schema } from "effect";
import type { Attribute, Choice, Element, Primitive, Type } from "../model/index.js";
import {
  bigintPrimitives,
  binaryPrimitives,
  choiceMembers,
  formatPrimitive,
  integerRanges,
  parsePrimitive,
  permitsChoice,
  stringPrimitives,
  type Types,
  temporalPrimitives,
} from "../runtime/codec.js";
import { wildcard } from "../runtime/xml-element.js";

type Scalar = Extract<Type, { kind: "primitive" }>;
// Reflection cannot promise compile-time fields for a contract loaded at runtime.
// Rebuild the same AST with unknown static types, retaining all runtime validators.
const dynamic = (schema: Schema.Top): Schema.Codec<unknown> =>
  Schema.make<Schema.Codec<unknown>>(schema.ast);
const float = new Set<Primitive>(["float", "double"]);
const bigPattern = (p: Primitive): RegExp => {
  if (p === "positiveInteger") return /^[1-9]\d*$/;
  if (p === "nonNegativeInteger" || p === "unsignedLong") return /^(?:0|[1-9]\d*)$/;
  if (p === "negativeInteger") return /^-[1-9]\d*$/;
  if (p === "nonPositiveInteger") return /^(?:0|-[1-9]\d*)$/;
  return /^-?(?:0|[1-9]\d*)$/;
};
function fromScalar(type: Scalar, value: unknown): unknown {
  if (bigintPrimitives.has(type.primitive) || binaryPrimitives.has(type.primitive)) {
    if (typeof value !== "string") throw new Error("Expected JSON string");
    return parsePrimitive(type.primitive, value);
  }
  if (float.has(type.primitive) && typeof value === "string") {
    if (!["INF", "-INF", "NaN"].includes(value))
      throw new Error("Invalid special floating point value");
    return parsePrimitive(type.primitive, value);
  }
  return value;
}
function toScalar(type: Scalar, value: unknown): unknown {
  const text = formatPrimitive(type, value);
  return bigintPrimitives.has(type.primitive) ||
    binaryPrimitives.has(type.primitive) ||
    (float.has(type.primitive) && typeof value === "number" && !Number.isFinite(value))
    ? text
    : value;
}

const choiceFilter = (choice: Choice) => {
  const names = [...new Set(choice.alternatives.flatMap((a) => [...a.required, ...a.optional]))];
  const anyOf = choice.alternatives.map((a) => {
    const excluded = names.filter((n) => !a.required.includes(n) && !a.optional.includes(n));
    return {
      ...(a.required.length ? { required: a.required } : {}),
      ...(excluded.length ? { not: { anyOf: excluded.map((n) => ({ required: [n] })) } } : {}),
    };
  });
  return Schema.makeFilter<unknown>(
    (value) =>
      permitsChoice(choice, new Set(Object.keys(value as object))) ||
      `Expected exactly one choice branch among ${names.join(", ")}`,
    { toJsonSchema: () => ({ anyOf }) },
  );
};

/** Structural JSON schemas plus explicit conversion to/from SOAP's native JS values. */
export function jsonReflection(types: Types) {
  const cache = new Map<string, Schema.Codec<unknown>>();
  const ids = new Map(
    Object.keys(types)
      .sort()
      .map((id, index) => [id, `WsdlValue${index + 1}`]),
  );
  const get = (id: string) => {
    const t = types[id];
    if (!t) throw new Error(`Missing type ${id}`);
    return t;
  };
  const optional = (schema: Schema.Codec<unknown>) => Schema.optionalKey(schema);
  type Field = Schema.Codec<unknown> | ReturnType<typeof optional>;
  const withDescription = (schema: Schema.Codec<unknown>, doc?: string): Schema.Codec<unknown> => {
    const trimmed = doc?.trim();
    return trimmed ? dynamic(schema.annotate({ description: trimmed })) : schema;
  };
  const strictStruct = (fields: Record<string, Field>): Schema.Codec<unknown> => {
    const keys = new Set(Object.keys(fields));
    const excessKey = Schema.String.check(Schema.makeFilter((k) => !keys.has(k)));
    return dynamic(
      Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(excessKey, Schema.Never)]),
    );
  };
  const attributesField = (attributes: readonly Attribute[]): Field | undefined => {
    if (!attributes.length) return undefined;
    const fields: Record<string, Field> = Object.create(null);
    for (const a of attributes) {
      const schema = withDescription(typeSchema(a.type), a.documentation);
      fields[a.local] = a.required ? schema : optional(schema);
    }
    const schema = strictStruct(fields);
    return attributes.some((a) => a.required) ? schema : optional(schema);
  };
  const elementSchema = (e: Element): Schema.Codec<unknown> => {
    const base = e.nillable ? dynamic(Schema.NullOr(typeSchema(e.type))) : typeSchema(e.type);
    return withDescription(base, e.documentation);
  };
  const build = (type: Type): Schema.Codec<unknown> => {
    if (type.kind === "complex") {
      if (
        type.elements.some((e) => e.local === "__proto__") ||
        type.attributes.some((a) => a.local === "__proto__")
      )
        throw new Error("HttpApi reflection cannot represent an XML property named __proto__");
      const attrField = attributesField(type.attributes);
      if (type.compositor === "choice") {
        if (!type.elements.length) {
          const empty: Record<string, Field> = Object.create(null);
          if (attrField) empty.$attributes = attrField;
          return withDescription(strictStruct(empty), type.documentation);
        }
        const branches: Schema.Codec<unknown>[] = [];
        for (const e of type.elements) {
          const branch: Record<string, Field> = Object.create(null);
          let schema = elementSchema(e);
          if (e.max === "unbounded" || e.max > 1) {
            let array: Schema.Codec<readonly unknown[]> = Schema.Array(schema);
            if (e.min > 0) array = array.check(Schema.isMinLength(e.min));
            if (e.max !== "unbounded") array = array.check(Schema.isMaxLength(e.max));
            schema = dynamic(array);
          }
          branch[e.local] = schema;
          if (attrField) branch.$attributes = attrField;
          branches.push(strictStruct(branch));
        }
        if (type.elements.some((e) => e.min === 0)) {
          const empty: Record<string, Field> = Object.create(null);
          if (attrField) empty.$attributes = attrField;
          branches.push(strictStruct(empty));
        }
        const combined = branches.length === 1 ? branches[0]! : dynamic(Schema.Union(branches));
        return withDescription(combined, type.documentation);
      }
      const fields: Record<string, Field> = Object.create(null);
      const members = choiceMembers(type);
      for (const e of type.elements) {
        let schema = elementSchema(e);
        if (e.max === "unbounded" || e.max > 1) {
          let array: Schema.Codec<readonly unknown[]> = Schema.Array(schema);
          if (e.min > 0) array = array.check(Schema.isMinLength(e.min));
          if (e.max !== "unbounded") array = array.check(Schema.isMaxLength(e.max));
          schema = dynamic(array);
          fields[e.local] = members.has(e.local) ? optional(schema) : schema;
        } else fields[e.local] = e.min === 0 || members.has(e.local) ? optional(schema) : schema;
      }
      if (attrField) fields.$attributes = attrField;
      if (type.any) fields.$any = dynamic(wildcard(type.any));
      let struct = strictStruct(fields);
      for (const choice of type.choices ?? []) struct = dynamic(struct.check(choiceFilter(choice)));
      return withDescription(struct, type.documentation);
    }
    if (type.kind === "simpleContent") {
      if (type.attributes.some((a) => a.local === "__proto__"))
        throw new Error("HttpApi reflection cannot represent an XML property named __proto__");
      const fields: Record<string, Field> = Object.create(null);
      fields.$value = typeSchema(type.base);
      const attrField = attributesField(type.attributes);
      if (attrField) fields.$attributes = attrField;
      return withDescription(strictStruct(fields), type.documentation);
    }
    let base: Schema.Codec<unknown>;
    const p = type.primitive;
    const facets = type.facets;
    const applyNumberFacets = (schema: Schema.Schema<number>): Schema.Schema<number> => {
      let s = schema;
      if (facets?.minInclusive !== undefined) {
        const v = Number(facets.minInclusive);
        if (Number.isFinite(v)) s = s.check(Schema.isGreaterThanOrEqualTo(v));
      }
      if (facets?.maxInclusive !== undefined) {
        const v = Number(facets.maxInclusive);
        if (Number.isFinite(v)) s = s.check(Schema.isLessThanOrEqualTo(v));
      }
      if (facets?.minExclusive !== undefined) {
        const v = Number(facets.minExclusive);
        if (Number.isFinite(v)) s = s.check(Schema.isGreaterThan(v));
      }
      if (facets?.maxExclusive !== undefined) {
        const v = Number(facets.maxExclusive);
        if (Number.isFinite(v)) s = s.check(Schema.isLessThan(v));
      }
      return s;
    };
    if (p === "boolean") base = dynamic(Schema.Boolean);
    else if (bigintPrimitives.has(p))
      base = dynamic(
        Schema.String.check(Schema.isPattern(bigPattern(p))).annotate({
          description: "Integer encoded as a decimal string to preserve precision",
        }),
      );
    else if (p === "base64Binary")
      base = dynamic(
        Schema.String.check(
          Schema.isPattern(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/),
        ).annotate({ format: "byte" }),
      );
    else if (p === "hexBinary")
      base = dynamic(
        Schema.String.check(Schema.isPattern(/^(?:[0-9a-fA-F]{2})*$/)).annotate({
          format: "hex",
        }),
      );
    else if (float.has(p))
      base = dynamic(
        Schema.Union([
          applyNumberFacets(Schema.Number.check(Schema.isFinite())),
          Schema.Literals(["INF", "-INF", "NaN"]),
        ]),
      );
    else if (stringPrimitives.has(p) || temporalPrimitives.has(p) || p === "decimal") {
      let s: Schema.Schema<string> =
        p === "decimal"
          ? Schema.String.check(Schema.isPattern(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/))
          : Schema.String;
      if (stringPrimitives.has(p)) {
        if (facets?.length !== undefined)
          s = s.check(Schema.isMinLength(facets.length), Schema.isMaxLength(facets.length));
        if (facets?.minLength !== undefined) s = s.check(Schema.isMinLength(facets.minLength));
        if (facets?.maxLength !== undefined) s = s.check(Schema.isMaxLength(facets.maxLength));
      }
      if (facets?.pattern?.length === 1)
        s = s.check(Schema.isPattern(new RegExp(`^(?:${facets.pattern[0]})$`)));
      base = dynamic(s);
    } else {
      const bounds = integerRanges[p];
      const num = bounds
        ? Schema.Number.check(
            Schema.isInt(),
            Schema.isBetween({ minimum: Number(bounds[0]), maximum: Number(bounds[1]) }),
          )
        : Schema.Number.check(Schema.isInt());
      base = dynamic(applyNumberFacets(num));
    }
    if (type.enumeration && p !== "decimal") {
      const values = type.enumeration.map((v) => toScalar(type, parsePrimitive(p, v)));
      if (
        values.every(
          (v): v is string | number | boolean =>
            typeof v === "string" || typeof v === "number" || typeof v === "boolean",
        )
      )
        base = dynamic(Schema.Literals(values));
    }
    return withDescription(
      dynamic(
        base.check(
          Schema.makeFilter((value) => {
            try {
              formatPrimitive(type, fromScalar(type, value));
              return true;
            } catch {
              return `Invalid ${p} value`;
            }
          }),
        ),
      ),
      type.documentation,
    );
  };
  function typeSchema(id: string): Schema.Codec<unknown> {
    const existing = cache.get(id);
    if (existing) return existing;
    const target = get(id);
    const description = target.documentation?.trim();
    const schema: Schema.Codec<unknown> = dynamic(
      Schema.suspend(() => build(get(id))).annotate({
        identifier: ids.get(id)!,
        ...(description ? { description } : {}),
      }),
    );
    cache.set(id, schema);
    return schema;
  }
  const convertAttributes = (
    attributes: readonly Attribute[],
    raw: unknown,
    direction: "from" | "to",
    depth: number,
  ): Record<string, unknown> => {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw))
      throw new Error("Expected attributes object");
    const attrs = raw as Record<string, unknown>;
    const allowed = new Set(attributes.map((a) => a.local));
    if (Object.keys(attrs).some((k) => !allowed.has(k)))
      throw new Error("Unexpected attribute property");
    const converted: Record<string, unknown> = Object.create(null);
    for (const a of attributes)
      if (Object.hasOwn(attrs, a.local) && attrs[a.local] !== undefined)
        converted[a.local] = convert(
          { ...a, nillable: false, min: 1, max: 1 },
          attrs[a.local],
          direction,
          depth + 1,
        );
    return converted;
  };
  const convert = (e: Element, value: unknown, direction: "from" | "to", depth = 0): unknown => {
    if (depth > 128) throw new Error("JSON value nesting limit exceeded");
    if (value === null && e.nillable) return null;
    const type = get(e.type);
    if (type.kind === "primitive")
      return direction === "from" ? fromScalar(type, value) : toScalar(type, value);
    if (value === null || typeof value !== "object" || Array.isArray(value))
      throw new Error("Expected object");
    const record = value as Record<string, unknown>;
    if (type.kind === "simpleContent") {
      const allowed = new Set(type.attributes.length ? ["$value", "$attributes"] : ["$value"]);
      if (Object.keys(record).some((k) => !allowed.has(k))) throw new Error("Unexpected property");
      if (!Object.hasOwn(record, "$value")) throw new Error("Missing $value");
      const out: Record<string, unknown> = Object.create(null);
      out.$value = convert(
        { namespace: "", local: "$value", type: type.base, min: 1, max: 1, nillable: false },
        record.$value,
        direction,
        depth + 1,
      );
      if (Object.hasOwn(record, "$attributes") && record.$attributes !== undefined)
        out.$attributes = convertAttributes(type.attributes, record.$attributes, direction, depth);
      return out;
    }
    const allowed = new Set([
      ...type.elements.map((c) => c.local),
      ...(type.attributes.length ? ["$attributes"] : []),
      ...(type.any ? ["$any"] : []),
    ]);
    if (Object.keys(record).some((k) => !allowed.has(k))) throw new Error("Unexpected property");
    const out: Record<string, unknown> = Object.create(null);
    for (const child of type.elements) {
      if (!Object.hasOwn(record, child.local) || record[child.local] === undefined) continue;
      const v = record[child.local];
      if (child.max === "unbounded" || child.max > 1) {
        if (!Array.isArray(v)) throw new Error("Expected array");
        out[child.local] = v.map((item) => convert(child, item, direction, depth + 1));
      } else out[child.local] = convert(child, v, direction, depth + 1);
    }
    // An XmlAny.Element is already plain JSON, and the schema has validated it.
    if (Object.hasOwn(record, "$any")) out.$any = record.$any;
    if (Object.hasOwn(record, "$attributes") && record.$attributes !== undefined)
      out.$attributes = convertAttributes(type.attributes, record.$attributes, direction, depth);
    return out;
  };
  return {
    schema: elementSchema,
    fromJson: (e: Element, value: unknown): unknown => {
      const json = Schema.decodeUnknownSync(elementSchema(e), { onExcessProperty: "error" })(value);
      return convert(e, json, "from");
    },
    toJson: (e: Element, value: unknown): unknown =>
      Schema.decodeUnknownSync(elementSchema(e), { onExcessProperty: "error" })(
        convert(e, value, "to"),
      ),
  };
}
