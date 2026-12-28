import type { Element, Type } from "../model/index.js";
import {
  bigintPrimitives,
  binaryPrimitives,
  choiceMembers,
  decodePrimitive,
  encodeElement,
  formatPrimitive,
  stringPrimitives,
  type Types,
} from "../runtime/codec.js";
import { element as xmlElement } from "../runtime/xml-any.js";

type Scalar = Extract<Type, { kind: "primitive" }>;

const lexicalCandidates: Readonly<Record<string, readonly string[]>> = {
  boolean: ["true"],
  date: ["2000-01-01"],
  dateTime: ["2000-01-01T00:00:00Z"],
  time: ["00:00:00Z"],
  duration: ["P1D"],
  gYear: ["2000"],
  gYearMonth: ["2000-01"],
  gMonthDay: ["--01-01"],
  gDay: ["---01"],
  gMonth: ["--01"],
  language: ["en"],
  anyURI: ["urn:sample"],
};

/** Moves a numeric bound by one unit, for exclusive limits. */
const shift = (bound: string, by: 1 | -1): string => {
  const whole = /^[+-]?\d+$/.test(bound) ? BigInt(bound) : BigInt(Math.trunc(Number(bound)) || 0);
  return String(whole + BigInt(by));
};

function sampleScalar(type: Scalar, label: string): unknown {
  const { facets, primitive } = type;
  const candidates = [...(type.enumeration ?? [])];
  if (!candidates.length) {
    const bounds = [facets?.minInclusive, facets?.maxInclusive].filter((v) => v !== undefined);
    if (stringPrimitives.has(primitive)) {
      const length = facets?.length ?? facets?.maxLength;
      const minimum = facets?.length ?? facets?.minLength ?? 0;
      for (const seed of [...(lexicalCandidates[primitive] ?? []), "sample"])
        candidates.push(seed.padEnd(minimum, "x").slice(0, length));
    } else if (binaryPrimitives.has(primitive)) {
      const bytes = new Uint8Array(facets?.length ?? facets?.minLength ?? 0);
      candidates.push(formatPrimitive({ kind: "primitive", primitive }, bytes));
    } else if (lexicalCandidates[primitive]) candidates.push(...lexicalCandidates[primitive]);
    else {
      candidates.push("1", "0", "-1");
      if (facets?.minExclusive !== undefined) candidates.push(shift(facets.minExclusive, 1));
      if (facets?.maxExclusive !== undefined) candidates.push(shift(facets.maxExclusive, -1));
    }
    candidates.push(...bounds);
  }
  for (const candidate of candidates) {
    try {
      const value = decodePrimitive(type, candidate);
      formatPrimitive(type, value);
      return value;
    } catch {
      // Try the next candidate; the facets rule this one out.
    }
  }
  throw new Error(
    `Cannot derive a sample ${bigintPrimitives.has(primitive) ? "integer" : primitive} for ${label}; supply a value`,
  );
}

/**
 * Builds the smallest valid value: required members only, first workable choice branch.
 * Deterministic, and validated by the codec that encodes it. `overrides` replaces root members
 * and selects the choice branch containing them.
 */
export function sampleElement(
  element: Element,
  types: Types,
  overrides: Readonly<Record<string, unknown>> = {},
): unknown {
  const active = new Set<string>();
  const build = (
    e: Element,
    label: string,
    given: Readonly<Record<string, unknown>> = {},
  ): unknown => {
    const type = types[e.type];
    if (!type) throw new Error(`Missing type ${e.type}`);
    if (type.kind === "primitive") {
      const preset = e.fixed ?? e.default;
      return preset === undefined ? sampleScalar(type, label) : decodePrimitive(type, preset);
    }
    // A finite value never needs a type inside itself, so a repeat means this branch cannot end.
    if (active.has(e.type)) throw new Error(`Recursive content at ${label}; supply a value`);
    active.add(e.type);
    try {
      const out: Record<string, unknown> = {};
      const required = type.attributes.filter((a) => a.required);
      if (Object.hasOwn(given, "$attributes")) out.$attributes = given.$attributes;
      else if (required.length)
        out.$attributes = Object.fromEntries(
          required.map((a) => [
            a.local,
            build({ ...a, min: 1, max: 1, nillable: false }, `${label}/@${a.local}`),
          ]),
        );
      if (type.kind === "simpleContent") {
        out.$value = Object.hasOwn(given, "$value")
          ? given.$value
          : build({ ...e, type: type.base, min: 1, max: 1, nillable: false }, `${label}/$value`);
        return out;
      }
      const byName = new Map(type.elements.map((child) => [child.local, child]));
      const member = (name: string): unknown => {
        if (Object.hasOwn(given, name)) return given[name];
        const child = byName.get(name)!;
        const path = `${label}/${name}`;
        return child.max === "unbounded" || child.max > 1
          ? Array.from({ length: child.min }, () => build(child, path))
          : build(child, path);
      };
      const choose = (
        alternatives: readonly {
          readonly required: readonly string[];
          readonly optional: readonly string[];
        }[],
      ): void => {
        const names = new Set(alternatives.flatMap((a) => [...a.required, ...a.optional]));
        const supplied = Object.keys(given).filter((name) => names.has(name));
        let failure: unknown = new Error(`No choice branch at ${label} contains the overrides`);
        for (const a of alternatives) {
          if (!supplied.every((n) => a.required.includes(n) || a.optional.includes(n))) continue;
          try {
            const values = [...new Set([...a.required, ...supplied])].map(
              (name) => [name, member(name)] as const,
            );
            Object.assign(out, Object.fromEntries(values));
            return;
          } catch (e) {
            failure = e;
          }
        }
        throw failure;
      };
      if (type.compositor === "choice") {
        if (type.elements.length)
          choose(
            type.elements.map((child) =>
              child.min === 0
                ? { required: [], optional: [child.local] }
                : { required: [child.local], optional: [] },
            ),
          );
      } else {
        const members = choiceMembers(type);
        for (const child of type.elements) {
          if (members.has(child.local)) continue;
          if (child.min > 0 || child.max !== 1 || Object.hasOwn(given, child.local))
            out[child.local] = member(child.local);
        }
        for (const choice of type.choices ?? []) choose(choice.alternatives);
        if (type.any) {
          const { namespace } = type.any;
          const uri = Array.isArray(namespace) ? (namespace[0] as string) : "urn:sample";
          out.$any =
            given.$any ?? Array.from({ length: type.any.min }, () => xmlElement(`{${uri}}sample`));
        }
      }
      for (const name of Object.keys(given)) if (!Object.hasOwn(out, name)) out[name] = given[name];
      return out;
    } finally {
      active.delete(e.type);
    }
  };
  const value = build(element, element.local, overrides);
  encodeElement(element, value, types);
  return value;
}
