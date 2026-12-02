import { Schema } from "effect";
import type { Element, Primitive, Type } from "../model/index.js";
import {
  bigintPrimitives,
  binaryPrimitives,
  encodeElement,
  formatPrimitive,
  integerRanges,
  parsePrimitive,
  stringPrimitives,
  type Types,
  temporalPrimitives,
} from "../runtime/codec.js";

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
  const strictStruct = (fields: Record<string, Field>): Schema.Codec<unknown> => {
    const keys = new Set(Object.keys(fields));
    const excessKey = Schema.String.check(Schema.makeFilter((k) => !keys.has(k)));
    return dynamic(
      Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(excessKey, Schema.Never)]),
    );
  };
  const elementSchema = (e: Element): Schema.Codec<unknown> =>
    e.nillable ? dynamic(Schema.NullOr(typeSchema(e.type))) : typeSchema(e.type);
  const build = (type: Type): Schema.Codec<unknown> => {
    if (type.kind === "complex") {
      if (
        type.elements.some((e) => e.local === "__proto__") ||
        type.attributes.some((a) => a.local === "__proto__")
      )
        throw new Error("HttpApi reflection cannot represent an XML property named __proto__");
      const fields: Record<string, Field> = Object.create(null);
      for (const e of type.elements) {
        let schema = elementSchema(e);
        if (e.max === "unbounded" || e.max > 1) {
          let array: Schema.Codec<readonly unknown[]> = Schema.Array(schema);
          if (e.min > 0) array = array.check(Schema.isMinLength(e.min));
          if (e.max !== "unbounded") array = array.check(Schema.isMaxLength(e.max));
          schema = dynamic(array);
          fields[e.local] = schema;
        } else fields[e.local] = e.min === 0 ? optional(schema) : schema;
      }
      if (type.attributes.length) {
        const attributes: Record<string, Field> = Object.create(null);
        for (const a of type.attributes)
          attributes[a.local] = a.required ? typeSchema(a.type) : optional(typeSchema(a.type));
        const schema = strictStruct(attributes);
        fields.$attributes = type.attributes.some((a) => a.required) ? schema : optional(schema);
      }
      return strictStruct(fields);
    }
    if (type.kind === "simpleContent") throw new Error("simpleContent not yet implemented");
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
    return dynamic(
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
    );
  };
  function typeSchema(id: string): Schema.Codec<unknown> {
    const existing = cache.get(id);
    if (existing) return existing;
    get(id);
    const schema: Schema.Codec<unknown> = dynamic(
      Schema.suspend(() => build(get(id))).annotate({
        identifier: ids.get(id)!,
      }),
    );
    cache.set(id, schema);
    return schema;
  }
  const convert = (e: Element, value: unknown, direction: "from" | "to", depth = 0): unknown => {
    if (depth > 128) throw new Error("JSON value nesting limit exceeded");
    if (value === null && e.nillable) return null;
    const type = get(e.type);
    if (type.kind === "primitive")
      return direction === "from" ? fromScalar(type, value) : toScalar(type, value);
    if (type.kind === "simpleContent") throw new Error("simpleContent not yet implemented");
    if (value === null || typeof value !== "object" || Array.isArray(value))
      throw new Error("Expected object");
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = Object.create(null);
    for (const child of type.elements) {
      if (!Object.hasOwn(record, child.local)) continue;
      const v = record[child.local];
      if (child.max === "unbounded" || child.max > 1) {
        if (!Array.isArray(v)) throw new Error("Expected array");
        out[child.local] = v.map((item) => convert(child, item, direction, depth + 1));
      } else out[child.local] = convert(child, v, direction, depth + 1);
    }
    if (Object.hasOwn(record, "$attributes")) {
      const attrs = record.$attributes;
      if (attrs === null || typeof attrs !== "object" || Array.isArray(attrs))
        throw new Error("Expected attributes object");
      const converted: Record<string, unknown> = Object.create(null);
      for (const a of type.attributes)
        if (Object.hasOwn(attrs, a.local))
          converted[a.local] = convert(
            { ...a, nillable: false, min: 1, max: 1 },
            (attrs as Record<string, unknown>)[a.local],
            direction,
            depth + 1,
          );
      out.$attributes = converted;
    }
    return out;
  };
  return {
    schema: elementSchema,
    fromJson: (e: Element, value: unknown): unknown => {
      const json = Schema.decodeUnknownSync(elementSchema(e), { onExcessProperty: "error" })(value);
      const native = convert(e, json, "from");
      encodeElement(e, native, types);
      return native;
    },
    toJson: (e: Element, value: unknown): unknown => {
      encodeElement(e, value, types);
      return Schema.decodeUnknownSync(elementSchema(e), { onExcessProperty: "error" })(
        convert(e, value, "to"),
      );
    },
  };
}
