import { Effect } from "effect";
import { GenerationError } from "./errors.js";
import type { Contract, Element, Generated, Type } from "./model/index.js";
import {
  bigintPrimitives,
  binaryPrimitives,
  choiceMembers,
  integerRanges,
  parsePrimitive,
  temporalPrimitives,
} from "./runtime/codec.js";
import { parseEndpoint } from "./runtime/invoke.js";
import { type Selection, selectPort } from "./selection.js";
import { XSD } from "./xml.js";

export const version = "0.2.0";
export interface GenerateOptions extends Selection {
  /** Default endpoint for the generated client, replacing the published address. */
  readonly endpoint?: string;
}

const json = (value: unknown): string =>
  JSON.stringify(value, null, 2).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");

const identifier = (name: string): string => {
  const sanitized = name.replace(/[^A-Za-z0-9_$]/g, "_");
  return /^[A-Za-z_$]/.test(sanitized) ? sanitized : `_${sanitized}`;
};

const pascalCase = (name: string): string => {
  const parts = name.split(/[^A-Za-z0-9]+/).filter(Boolean);
  const joined = parts.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join("");
  if (!joined) return "_";
  return /^[A-Za-z_$]/.test(joined) ? joined : `_${joined}`;
};

const isIdent = (name: string): boolean => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name);
const propKey = (name: string): string =>
  name === "__proto__" ? '["__proto__"]' : isIdent(name) ? name : json(name);
const typePropKey = (name: string): string => (isIdent(name) ? name : json(name));

const formatJsDoc = (doc: string | undefined, indent = ""): string => {
  if (!doc) return "";
  const trimmed = doc.trim();
  if (!trimmed) return "";
  const safe = trimmed
    .replaceAll("*/", "*\\/")
    .replaceAll("\u2028", "\n")
    .replaceAll("\u2029", "\n");
  const lines = safe.split(/\r?\n/);
  if (lines.length === 1) return `${indent}/** ${lines[0]} */\n`;
  return `${indent}/**\n${lines.map((line) => (line ? `${indent} * ${line}` : `${indent} *`)).join("\n")}\n${indent} */\n`;
};

const withDocAnnotation = (expr: string, doc: string | undefined): string => {
  const trimmed = doc?.trim();
  return trimmed ? `${expr}.annotate({ description: ${json(trimmed)} })` : expr;
};

const withFieldDocAnnotation = (expr: string, doc: string | undefined): string => {
  const trimmed = doc?.trim();
  return trimmed ? `${expr}.annotateKey({ description: ${json(trimmed)} })` : expr;
};

const reserved = new Set([
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "new",
  "null",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
  "let",
  "static",
  "implements",
  "interface",
  "package",
  "private",
  "protected",
  "public",
  "await",
  "constructor",
  "__proto__",
  "then",
]);

const globalReserved = new Set([
  "Schema",
  "Uint8Array",
  "ReadonlyArray",
  "Record",
  "Array",
  "Object",
  "String",
  "Number",
  "Boolean",
  "BigInt",
  "Symbol",
  "Error",
  "RegExp",
  "Set",
  "Map",
  "Math",
  "Date",
  "JSON",
  "NaN",
  "Infinity",
  "undefined",
  "never",
  "unknown",
  "any",
  "string",
  "number",
  "boolean",
  "bigint",
  "object",
  "symbol",
]);

function names(extra: Iterable<string> = []) {
  const used = new Set([...reserved, ...extra]);
  return (value: string) => {
    const base = identifier(value);
    let name = base;
    let suffix = 2;
    while (used.has(name)) name = `${base}_${suffix++}`;
    used.add(name);
    return name;
  };
}

const FLOAT_PRIMITIVES = new Set(["float", "double"]);

const NUMBER_INT_PRIMITIVES = new Set([
  "byte",
  "short",
  "int",
  "unsignedByte",
  "unsignedShort",
  "unsignedInt",
]);

function computeTypeHints(types: Readonly<Record<string, Type>>): Map<string, string> {
  const hints = new Map<string, string>();
  const xsdPrefix = `{${XSD}}`;
  const baseHint = (id: string): string => {
    if (id.startsWith(xsdPrefix)) return `Xsd${pascalCase(id.slice(xsdPrefix.length))}`;
    const afterNs = id.slice(id.indexOf("}") + 1);
    const withoutInline = afterInline(afterNs);
    return pascalCase(withoutInline);
  };
  const afterInline = (local: string): string =>
    local.endsWith("#type") ? local.slice(0, -"#type".length) : local;

  const visit = (id: string, hint: string) => {
    if (hints.has(id)) return;
    hints.set(id, hint);
    const t = types[id];
    if (t?.kind === "simpleContent") {
      if (t.base === `${id}/base`) {
        visit(t.base, `${hint}Value`);
      }
      for (const [i, a] of t.attributes.entries()) {
        if (a.type === `${id}/attribute/${i}`) {
          visit(a.type, `${hint}${pascalCase(a.local)}`);
        }
      }
      return;
    }
    if (t?.kind !== "complex") return;
    for (const [i, e] of t.elements.entries()) {
      if (e.type === `${id}/element/${i}`) {
        visit(e.type, `${hint}${pascalCase(e.local)}`);
      }
    }
    for (const [i, a] of t.attributes.entries()) {
      if (a.type === `${id}/attribute/${i}`) {
        visit(a.type, `${hint}${pascalCase(a.local)}`);
      }
    }
  };

  for (const id of Object.keys(types)) {
    if (!id.includes("/element/") && !id.includes("/attribute/")) {
      visit(id, baseHint(id));
    }
  }
  for (const id of Object.keys(types)) {
    if (!hints.has(id)) hints.set(id, baseHint(id));
  }
  return hints;
}

function orderTypes(types: Readonly<Record<string, Type>>): {
  readonly order: readonly string[];
  readonly recursive: ReadonlySet<string>;
} {
  const ids = Object.keys(types);
  const deps = new Map<string, Set<string>>();
  for (const id of ids) {
    const t = types[id]!;
    const set = new Set<string>();
    if (t.kind === "complex") {
      for (const e of t.elements) set.add(e.type);
      for (const a of t.attributes) set.add(a.type);
    } else if (t.kind === "simpleContent") {
      set.add(t.base);
      for (const a of t.attributes) set.add(a.type);
    }
    deps.set(id, set);
  }

  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const order: string[] = [];
  const recursive = new Set<string>();

  const strongConnect = (v: string) => {
    indices.set(v, index);
    lowlink.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);

    for (const w of [...(deps.get(v) ?? [])].sort()) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const scc: string[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
        if (w === v) break;
      }
      scc.sort();
      const isCycle = scc.length > 1 || (deps.get(v)?.has(v) ?? false);
      for (const id of scc) {
        if (isCycle) recursive.add(id);
        order.push(id);
      }
    }
  };

  for (const id of ids) {
    if (!indices.has(id)) strongConnect(id);
  }
  return { order, recursive };
}

const STRICT_HELPER = `const _strict = <S extends Schema.Struct<Schema.Struct.Fields>>(
  schema: S,
): Schema.Codec<S["Type"]> => {
  const keys = new Set(Object.keys(schema.fields));
  const excessKey = Schema.String.check(Schema.makeFilter((k) => !keys.has(k)));
  return Schema.make<Schema.Codec<S["Type"]>>(
    Schema.StructWithRest(schema, [Schema.Record(excessKey, Schema.Never)]).ast,
  );
};`;

const CHOICE_HELPER = `const _choices = <A>(
  schema: Schema.Codec<unknown>,
  choices: ReadonlyArray<ReadonlyArray<readonly [ReadonlyArray<string>, ReadonlyArray<string>]>>,
): Schema.Codec<A> => {
  const checks = choices.map((alternatives) => {
    const names = [...new Set(alternatives.flat(2))];
    return Schema.makeFilter<unknown>(
      (value) => {
        const present = names.filter((n) => Object.hasOwn(value as object, n));
        return (
          alternatives.some(
            ([required, optional]) =>
              required.every((n) => present.includes(n)) &&
              present.every((n) => required.includes(n) || optional.includes(n)),
          ) || \`Expected exactly one choice branch among \${names.join(", ")}\`
        );
      },
      {
        toJsonSchema: () => ({
          anyOf: alternatives.map(([required, optional]) => {
            const excluded = names.filter((n) => !required.includes(n) && !optional.includes(n));
            return {
              ...(required.length ? { required: [...required] } : {}),
              ...(excluded.length
                ? { not: { anyOf: excluded.map((n) => ({ required: [n] })) } }
                : {}),
            };
          }),
        }),
      },
    );
  });
  return Schema.make<Schema.Codec<A>>(checks.reduce((s, check) => s.check(check), schema).ast);
};`;

const XML_STRING_HELPER = `const _isXmlString = (value: string): boolean =>
  !/[^\\u0009\\u000A\\u000D\\u0020-\\uD7FF\\uE000-\\uFFFD\\u{10000}-\\u{10FFFF}]/u.test(value);`;

const DECIMAL_KEY_HELPER = `const _decimalKey = (text: string): string => {
  const negative = text.startsWith("-");
  const [a = "", b = ""] = text.replace(/^[+-]/, "").split(".");
  const whole = a.replace(/^0+/, "") || "0";
  const fraction = b.replace(/0+$/, "");
  return \`\${negative && (whole !== "0" || fraction) ? "-" : ""}\${whole}.\${fraction}\`;
};`;

const COMPARE_DECIMAL_HELPER = `const _compareDecimal = (a: string, b: string): number => {
  const split = (s: string) => {
    const neg = s.startsWith("-");
    const [w = "", f = ""] = s.replace(/^[+-]/, "").split(".");
    const whole = w.replace(/^0+/, "");
    const frac = f.replace(/0+$/, "");
    const zero = whole === "" && frac === "";
    return { neg: zero ? false : neg, whole, frac };
  };
  const x = split(a);
  const y = split(b);
  if (x.neg !== y.neg) return x.neg ? -1 : 1;
  const sign = x.neg ? -1 : 1;
  if (x.whole.length !== y.whole.length) return (x.whole.length < y.whole.length ? -1 : 1) * sign;
  if (x.whole !== y.whole) return (x.whole < y.whole ? -1 : 1) * sign;
  if (x.frac !== y.frac) return (x.frac < y.frac ? -1 : 1) * sign;
  return 0;
};`;

const CHECK_DIGITS_HELPER = `const _checkDigits = (
  lexical: string,
  totalDigits?: number,
  fractionDigits?: number,
): boolean => {
  const [whole = "", frac = ""] = lexical.replace(/^[+-]/, "").split(".");
  const sigWhole = whole.replace(/^0+/, "");
  const sigFrac = frac.replace(/0+$/, "");
  const total =
    sigWhole === "" ? sigFrac.replace(/^0+/, "").length || 1 : sigWhole.length + sigFrac.length;
  if (totalDigits !== undefined && total > totalDigits) return false;
  if (fractionDigits !== undefined && sigFrac.length > fractionDigits) return false;
  return true;
};`;

const BASE64_HELPER = `const _base64 = (bytes: Uint8Array): string => {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
};`;

const HEX_HELPER = `const _hex = (bytes: Uint8Array): string => {
  let text = "";
  for (const byte of bytes) text += byte.toString(16).padStart(2, "0").toUpperCase();
  return text;
};`;

const TEMPORAL_HELPER = `const _checkTz = (tz: string | undefined): boolean => {
  if (!tz || tz === "Z") return true;
  const h = Number(tz.slice(1, 3));
  const m = Number(tz.slice(4));
  return !(h > 14 || m > 59 || (h === 14 && m !== 0));
};

const _isTemporal = (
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
): boolean => {
  if (kind === "duration") {
    const match =
      /^-?P(?:(\\d+)Y)?(?:(\\d+)M)?(?:(\\d+)D)?(?:T(?:(\\d+)H)?(?:(\\d+)M)?(?:(\\d+(?:\\.\\d+)?)S)?)?$/.exec(
        value,
      );
    if (!match) return false;
    const hasDate = match[1] !== undefined || match[2] !== undefined || match[3] !== undefined;
    const hasTime = match[4] !== undefined || match[5] !== undefined || match[6] !== undefined;
    return (hasDate || hasTime) && (!value.includes("T") || hasTime);
  }
  const zone = "(Z|[+-]\\\\d{2}:\\\\d{2})?";
  if (kind === "gYear") {
    const match = new RegExp(\`^(-?(?:[0-9]{4}|[1-9][0-9]{4,}))\${zone}$\`).exec(value);
    return Boolean(match && BigInt(match[1]!) !== 0n && _checkTz(match[2]));
  }
  if (kind === "gYearMonth") {
    const match = new RegExp(\`^(-?(?:[0-9]{4}|[1-9][0-9]{4,}))-(\\\\d{2})\${zone}$\`).exec(value);
    if (!match) return false;
    const month = Number(match[2]);
    return BigInt(match[1]!) !== 0n && month >= 1 && month <= 12 && _checkTz(match[3]);
  }
  if (kind === "gMonthDay") {
    const match = new RegExp(\`^--(\\\\d{2})-(\\\\d{2})\${zone}$\`).exec(value);
    if (!match) return false;
    const month = Number(match[1]);
    const day = Number(match[2]);
    const days = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1]! && _checkTz(match[3]);
  }
  if (kind === "gDay") {
    const match = new RegExp(\`^---(\\\\d{2})\${zone}$\`).exec(value);
    if (!match) return false;
    const day = Number(match[1]);
    return day >= 1 && day <= 31 && _checkTz(match[2]);
  }
  if (kind === "gMonth") {
    const match = new RegExp(\`^--(\\\\d{2})(?:--)?\${zone}$\`).exec(value);
    if (!match) return false;
    const month = Number(match[1]);
    return month >= 1 && month <= 12 && _checkTz(match[2]);
  }
  const date = "(-?(?:[0-9]{4}|[1-9][0-9]{4,}))-(\\\\d{2})-(\\\\d{2})";
  const time = "(\\\\d{2}):(\\\\d{2}):(\\\\d{2})(\\\\.\\\\d+)?";
  const match = new RegExp(
    \`^\${kind === "time" ? time : date + (kind === "dateTime" ? \`T\${time}\` : "")}\${zone}$\`,
  ).exec(value);
  if (!match) return false;
  if (kind !== "time") {
    const year = BigInt(match[1]!);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const leap = year % 4n === 0n && (year % 100n !== 0n || year % 400n === 0n);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (year === 0n || month < 1 || month > 12 || day < 1 || day > days[month - 1]!) return false;
  }
  if (kind !== "date") {
    const offset = kind === "time" ? 1 : 4;
    const hour = Number(match[offset]);
    const minute = Number(match[offset + 1]);
    const second = Number(match[offset + 2]);
    const fraction = match[offset + 3];
    if (
      hour > 24 ||
      minute > 59 ||
      second > 59 ||
      (hour === 24 && (minute !== 0 || second !== 0 || Boolean(fraction && /[1-9]/.test(fraction))))
    )
      return false;
  }
  return _checkTz(match.at(-1));
};`;

const decimalKey = (text: string): string => {
  const negative = text.startsWith("-");
  const [a = "", b = ""] = text.replace(/^[+-]/, "").split(".");
  const whole = a.replace(/^0+/, "") || "0";
  const fraction = b.replace(/0+$/, "");
  return `${negative && (whole !== "0" || fraction) ? "-" : ""}${whole}.${fraction}`;
};

export function generate(
  contract: Contract,
  options: GenerateOptions = {},
): Effect.Effect<Generated, GenerationError> {
  return Effect.try({
    try: () => {
      const port = selectPort(contract, options);
      if (options.endpoint !== undefined) parseEndpoint(options.endpoint);
      const endpoint = options.endpoint ?? port.endpoint;
      const endpointRequired = options.endpoint === undefined && port.endpointRequired === true;
      const reachable = new Set<string>();
      const visit = (id: string) => {
        if (reachable.has(id)) return;
        reachable.add(id);
        const t = contract.types[id];
        if (!t) throw new Error(`Missing type ${id}`);
        if (t.kind === "primitive")
          for (const value of t.enumeration ?? []) parsePrimitive(t.primitive, value);
        if (t.kind === "complex") {
          for (const e of t.elements) visit(e.type);
          for (const a of t.attributes) visit(a.type);
        }
        if (t.kind === "simpleContent") {
          visit(t.base);
          for (const a of t.attributes) visit(a.type);
        }
      };
      for (const op of port.operations) {
        visit(op.input.type);
        if (op.output && !op.oneWay) visit(op.output.type);
        for (const f of op.faults) visit(f.element.type);
        for (const h of op.inputHeaders ?? []) visit(h.element.type);
        for (const h of op.outputHeaders ?? []) visit(h.element.type);
      }
      const types = Object.fromEntries(
        [...reachable].sort().map((id) => [id, contract.types[id]!]),
      );

      const serviceLocal = port.service.slice(port.service.indexOf("}") + 1);
      const clientName = `${pascalCase(serviceLocal)}Client`;
      const clientShapeName = `${clientName}Shape`;

      const allocateMethod = names();
      const hasWildcard = Object.values(types).some((t) => t.kind === "complex" && t.any);
      const allocateExport = names([
        ...globalReserved,
        ...(hasWildcard ? ["XmlElement", "xmlAny"] : []),
        clientName,
        clientShapeName,
        "names",
      ]);

      const operations = port.operations.map((op) => {
        const opBase = pascalCase(op.name);
        const method = allocateMethod(op.name.charAt(0).toLowerCase() + op.name.slice(1));
        const inputName = allocateExport(`${opBase}Input`);
        const outputName = allocateExport(`${opBase}Output`);
        const faultName = allocateExport(`${opBase}Fault`);
        const faults = op.faults.map((f) => {
          const fBase = pascalCase(f.name);
          const schemaName = allocateExport(fBase.endsWith("Fault") ? fBase : `${fBase}Fault`);
          return { fault: f, schemaName };
        });
        return { op, method, inputName, outputName, faultName, faults };
      });

      const hints = computeTypeHints(types);
      const typeNames = new Map<string, string>();
      for (const id of Object.keys(types)) {
        typeNames.set(id, allocateExport(hints.get(id)!));
      }

      const { order, recursive } = orderTypes(types);

      let needsStrict = false;
      let needsChoices = false;
      let needsXmlString = false;
      let needsTemporal = false;
      let needsDecimalKey = false;
      let needsCompareDecimal = false;
      let needsDigits = false;
      let needsBase64 = false;
      let needsHex = false;

      const elementType = (e: Element): string =>
        `${typeNames.get(e.type)}${e.nillable ? " | null" : ""}`;

      const elementSchemaExpr = (e: Element): string => {
        const base = typeNames.get(e.type)!;
        return e.nillable ? `Schema.NullOr(${base})` : base;
      };

      const tsLiteral = (v: unknown): string =>
        typeof v === "bigint"
          ? `${v}n`
          : typeof v === "number" && !Number.isFinite(v)
            ? "number"
            : json(v);

      const jsLiteral = (v: unknown): string =>
        typeof v === "bigint"
          ? `${v}n`
          : typeof v === "number"
            ? Number.isNaN(v)
              ? "Number.NaN"
              : v === Infinity
                ? "Number.POSITIVE_INFINITY"
                : v === -Infinity
                  ? "Number.NEGATIVE_INFINITY"
                  : String(v)
            : json(v);

      const formatStructType = (
        entries: readonly { readonly doc?: string | undefined; readonly line: string }[],
        indent = "",
      ): string => {
        if (!entries.length) return "{}";
        if (!entries.some((e) => e.doc?.trim()))
          return `{ ${entries.map((e) => e.line).join(" ")} }`;
        const innerIndent = `${indent}  `;
        return `{\n${entries.map((e) => `${formatJsDoc(e.doc, innerIndent)}${innerIndent}${e.line}`).join("\n")}\n${indent}}`;
      };

      const attributesTypeEntry = (
        attributes: readonly {
          readonly local: string;
          readonly type: string;
          readonly required: boolean;
          readonly documentation?: string;
        }[],
      ): { readonly line: string } | undefined => {
        if (!attributes.length) return undefined;
        const inner = formatStructType(
          attributes.map((a) => ({
            doc: a.documentation,
            line: `readonly ${typePropKey(a.local)}${a.required ? "" : "?"}: ${typeNames.get(a.type)};`,
          })),
          "  ",
        );
        return {
          line: `readonly $attributes${attributes.some((a) => a.required) ? "" : "?"}: ${inner};`,
        };
      };

      const typeExpression = (t: Type): string => {
        if (t.kind === "primitive") {
          if (t.enumeration && t.primitive !== "decimal" && !binaryPrimitives.has(t.primitive))
            return [
              ...new Set(t.enumeration.map((v) => tsLiteral(parsePrimitive(t.primitive, v)))),
            ].join(" | ");
          if (t.primitive === "boolean") return "boolean";
          if (bigintPrimitives.has(t.primitive)) return "bigint";
          if (binaryPrimitives.has(t.primitive)) return "Uint8Array";
          if (NUMBER_INT_PRIMITIVES.has(t.primitive) || FLOAT_PRIMITIVES.has(t.primitive))
            return "number";
          return "string";
        }
        if (t.kind === "simpleContent") {
          const entries: { readonly doc?: string | undefined; readonly line: string }[] = [
            { line: `readonly $value: ${typeNames.get(t.base)};` },
          ];
          const attrEntry = attributesTypeEntry(t.attributes);
          if (attrEntry) entries.push(attrEntry);
          return formatStructType(entries);
        }
        const attrEntry = attributesTypeEntry(t.attributes);
        if (t.compositor === "choice") {
          if (!t.elements.length) return formatStructType(attrEntry ? [attrEntry] : []);
          const branches = t.elements.map((e) => {
            const repeated = e.max === "unbounded" || e.max > 1;
            const entries: { readonly doc?: string | undefined; readonly line: string }[] = [
              {
                doc: e.documentation,
                line: `readonly ${typePropKey(e.local)}: ${repeated ? `ReadonlyArray<${elementType(e)}>` : elementType(e)};`,
              },
            ];
            if (attrEntry) entries.push(attrEntry);
            return formatStructType(entries);
          });
          if (t.elements.some((e) => e.min === 0)) {
            branches.push(formatStructType(attrEntry ? [attrEntry] : []));
          }
          return branches.join(" | ");
        }
        const members = choiceMembers(t);
        const elementEntry = (e: Element, optional: boolean) => {
          const repeated = e.max === "unbounded" || e.max > 1;
          return {
            doc: e.documentation,
            line: `readonly ${typePropKey(e.local)}${optional ? "?" : ""}: ${repeated ? `ReadonlyArray<${elementType(e)}>` : elementType(e)};`,
          };
        };
        const entries: { readonly doc?: string | undefined; readonly line: string }[] = t.elements
          .filter((e) => !members.has(e.local))
          .map((e) => elementEntry(e, e.min === 0 && e.max === 1));
        if (attrEntry) entries.push(attrEntry);
        if (t.any) entries.push({ line: "readonly $any: ReadonlyArray<XmlElement>;" });
        if (!t.choices?.length) return formatStructType(entries);
        // Excluded members stay readable as `undefined`, and supplying two branches is an error.
        const unions = t.choices.map((choice) => {
          const names = new Set(choice.alternatives.flatMap((a) => [...a.required, ...a.optional]));
          const group = t.elements.filter((e) => names.has(e.local));
          return choice.alternatives
            .map((a) =>
              formatStructType(
                group.map((e) =>
                  a.required.includes(e.local)
                    ? elementEntry(e, false)
                    : a.optional.includes(e.local)
                      ? elementEntry(e, true)
                      : { line: `readonly ${typePropKey(e.local)}?: never;` },
                ),
              ),
            )
            .join(" | ");
        });
        return [
          ...(entries.length ? [formatStructType(entries)] : []),
          ...unions.map((u) => `(${u})`),
        ].join(" & ");
      };

      const primitiveSchemaExpr = (t: Extract<Type, { kind: "primitive" }>): string => {
        const p = t.primitive;
        const baseSchema = (): string => {
          if (t.enumeration && p !== "decimal") {
            const parsed: unknown[] = [];
            for (const raw of t.enumeration) {
              const value = parsePrimitive(p, raw);
              if (
                !parsed.some((existing) =>
                  existing instanceof Uint8Array && value instanceof Uint8Array
                    ? existing.length === value.length && existing.every((b, i) => b === value[i])
                    : Object.is(existing, value),
                )
              )
                parsed.push(value);
            }
            if (binaryPrimitives.has(p)) {
              const arrays = parsed
                .map((v) => `new Uint8Array([${[...(v as Uint8Array)].join(", ")}])`)
                .join(", ");
              return `Schema.Uint8Array.check(Schema.makeFilter((v) => [${arrays}].some((c) => c.length === v.length && c.every((b, i) => b === v[i])) || "Value is outside enumeration"))`;
            }
            if (
              parsed.every(
                (v) =>
                  typeof v === "string" ||
                  typeof v === "boolean" ||
                  typeof v === "bigint" ||
                  (typeof v === "number" && Number.isFinite(v)),
              )
            ) {
              return `Schema.Literals([${parsed.map(jsLiteral).join(", ")}])`;
            }
            const checks = parsed.map(jsLiteral).join(", ");
            return `Schema.Number.check(Schema.makeFilter((v) => [${checks}].some((c) => Object.is(c, v)) || "Value is outside enumeration"))`;
          }
          if (p === "boolean") return "Schema.Boolean";
          if (binaryPrimitives.has(p)) return "Schema.Uint8Array";
          if (bigintPrimitives.has(p)) {
            if (p === "nonPositiveInteger")
              return "Schema.BigInt.check(Schema.isLessThanOrEqualToBigInt(0n))";
            if (p === "negativeInteger") return "Schema.BigInt.check(Schema.isLessThanBigInt(0n))";
            if (p === "nonNegativeInteger")
              return "Schema.BigInt.check(Schema.isGreaterThanOrEqualToBigInt(0n))";
            if (p === "positiveInteger")
              return "Schema.BigInt.check(Schema.isGreaterThanBigInt(0n))";
            const bounds = integerRanges[p];
            if (bounds)
              return `Schema.BigInt.check(Schema.isBetweenBigInt({ minimum: ${bounds[0]}n, maximum: ${bounds[1]}n }))`;
            return "Schema.BigInt";
          }
          if (FLOAT_PRIMITIVES.has(p)) return "Schema.Number";
          if (NUMBER_INT_PRIMITIVES.has(p)) {
            const bounds = integerRanges[p];
            if (bounds)
              return `Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: ${Number(bounds[0])}, maximum: ${Number(bounds[1])} }))`;
            return "Schema.Number.check(Schema.isInt())";
          }
          if (p === "decimal") {
            const base =
              "Schema.String.check(Schema.isPattern(/^[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)$/))";
            if (!t.enumeration) return base;
            needsDecimalKey = true;
            const keys = [
              ...new Set(t.enumeration.map((v) => decimalKey(String(parsePrimitive(p, v))))),
            ];
            return `${base}.check(Schema.makeFilter((v) => new Set(${json(keys)}).has(_decimalKey(v)) || "Value is outside enumeration"))`;
          }
          if (temporalPrimitives.has(p)) {
            needsTemporal = true;
            return `Schema.String.check(Schema.makeFilter((v) => _isTemporal(v, ${json(p)}) || ${json(`Invalid ${p}`)}))`;
          }
          if (p === "language")
            return "Schema.String.check(Schema.isPattern(/^[a-zA-Z]{1,8}(?:-[a-zA-Z0-9]{1,8})*$/))";
          if (p === "NMTOKEN")
            return "Schema.String.check(Schema.isPattern(/^[_\\p{L}\\p{N}.:\\-\\u00B7\\u0300-\\u036F\\u203F-\\u2040]+$/u))";
          if (p === "Name")
            return "Schema.String.check(Schema.isPattern(/^[_\\p{L}:][_\\p{L}\\p{N}.:\\-\\u00B7\\u0300-\\u036F\\u203F-\\u2040]*$/u))";
          if (p === "NCName" || p === "ID" || p === "IDREF")
            return "Schema.String.check(Schema.isPattern(/^[_\\p{L}][_\\p{L}\\p{N}.\\-\\u00B7\\u0300-\\u036F\\u203F-\\u2040]*$/u))";
          if (p === "anyURI") {
            needsXmlString = true;
            return 'Schema.String.check(Schema.makeFilter((v) => (_isXmlString(v) && !/%(?![0-9a-fA-F]{2})/.test(v) && v.indexOf("#") === v.lastIndexOf("#") && !/\\s/.test(v)) || "Invalid anyURI"))';
          }
          if (p === "normalizedString") {
            needsXmlString = true;
            return 'Schema.String.check(Schema.makeFilter((v) => (_isXmlString(v) && !/[\\t\\n\\r]/.test(v)) || "Invalid normalizedString"))';
          }
          if (p === "token") {
            needsXmlString = true;
            return 'Schema.String.check(Schema.makeFilter((v) => (_isXmlString(v) && v === v.replace(/[\\t\\n\\r ]+/g, " ").trim()) || "Invalid token"))';
          }
          needsXmlString = true;
          return 'Schema.String.check(Schema.makeFilter((v) => _isXmlString(v) || "Invalid XML character"))';
        };

        const base = baseSchema();
        const facets = t.facets;
        if (!facets) return base;

        const facetChecks: string[] = [];
        const isBinary = binaryPrimitives.has(p);
        const isBigInt = bigintPrimitives.has(p);
        const isNumber = NUMBER_INT_PRIMITIVES.has(p) || FLOAT_PRIMITIVES.has(p);
        const isString = !isBinary && !isBigInt && !isNumber && p !== "boolean";

        if (facets.whiteSpace === "replace" && p === "string") {
          facetChecks.push(
            'Schema.makeFilter((v) => !/[\\t\\n\\r]/.test(v) || "Invalid whitespace")',
          );
        } else if (
          facets.whiteSpace === "collapse" &&
          (p === "string" || p === "normalizedString")
        ) {
          facetChecks.push(
            'Schema.makeFilter((v) => v === v.replace(/[\\t\\n\\r ]+/g, " ").trim() || "Invalid whitespace")',
          );
        }

        if (isBinary) {
          if (facets.length !== undefined)
            facetChecks.push(
              `Schema.makeFilter((v) => v.length === ${facets.length} || "Value length does not match length facet")`,
            );
          if (facets.minLength !== undefined)
            facetChecks.push(
              `Schema.makeFilter((v) => v.length >= ${facets.minLength} || "Value shorter than minLength facet")`,
            );
          if (facets.maxLength !== undefined)
            facetChecks.push(
              `Schema.makeFilter((v) => v.length <= ${facets.maxLength} || "Value longer than maxLength facet")`,
            );
        } else if (isString) {
          if (facets.length !== undefined) {
            facetChecks.push(`Schema.isMinCodePoints(${facets.length})`);
            facetChecks.push(`Schema.isMaxCodePoints(${facets.length})`);
          }
          if (facets.minLength !== undefined)
            facetChecks.push(`Schema.isMinCodePoints(${facets.minLength})`);
          if (facets.maxLength !== undefined)
            facetChecks.push(`Schema.isMaxCodePoints(${facets.maxLength})`);
        }

        if (facets.pattern?.length) {
          for (const pat of facets.pattern) {
            const anchored = json(`^(?:${pat})$`);
            if (p === "base64Binary") {
              needsBase64 = true;
              facetChecks.push(
                `Schema.makeFilter((v) => new RegExp(${anchored}).test(_base64(v)) || "Value does not match pattern facet")`,
              );
            } else if (p === "hexBinary") {
              needsHex = true;
              facetChecks.push(
                `Schema.makeFilter((v) => new RegExp(${anchored}).test(_hex(v)) || "Value does not match pattern facet")`,
              );
            } else {
              facetChecks.push(`Schema.isPattern(new RegExp(${anchored}))`);
            }
          }
        }

        if (facets.totalDigits !== undefined || facets.fractionDigits !== undefined) {
          needsDigits = true;
          const totalArg =
            facets.totalDigits !== undefined ? String(facets.totalDigits) : "undefined";
          const fracArg =
            facets.fractionDigits !== undefined ? String(facets.fractionDigits) : "undefined";
          const lex = p === "decimal" ? "v" : "String(v)";
          facetChecks.push(
            `Schema.makeFilter((v) => _checkDigits(${lex}, ${totalArg}, ${fracArg}) || "Value exceeds digit facets")`,
          );
        }

        const numBound = (
          raw: string,
          op: ">=" | "<=" | ">" | "<",
          fn: string,
          msg: string,
        ): string => {
          const b = parsePrimitive(p, raw) as number;
          return Number.isFinite(b)
            ? `Schema.${fn}(${b})`
            : `Schema.makeFilter((v) => (!Number.isNaN(v) && v ${op} ${jsLiteral(b)}) || ${json(msg)})`;
        };

        if (facets.minInclusive !== undefined) {
          if (isBigInt)
            facetChecks.push(
              `Schema.isGreaterThanOrEqualToBigInt(${parsePrimitive(p, facets.minInclusive) as bigint}n)`,
            );
          else if (isNumber)
            facetChecks.push(
              numBound(
                facets.minInclusive,
                ">=",
                "isGreaterThanOrEqualTo",
                "Value below minInclusive facet",
              ),
            );
          else if (p === "decimal") {
            needsCompareDecimal = true;
            facetChecks.push(
              `Schema.makeFilter((v) => _compareDecimal(v, ${json(facets.minInclusive)}) >= 0 || "Value below minInclusive facet")`,
            );
          } else if (temporalPrimitives.has(p)) {
            facetChecks.push(
              `Schema.makeFilter((v) => v >= ${json(facets.minInclusive)} || "Value below minInclusive facet")`,
            );
          }
        }
        if (facets.maxInclusive !== undefined) {
          if (isBigInt)
            facetChecks.push(
              `Schema.isLessThanOrEqualToBigInt(${parsePrimitive(p, facets.maxInclusive) as bigint}n)`,
            );
          else if (isNumber)
            facetChecks.push(
              numBound(
                facets.maxInclusive,
                "<=",
                "isLessThanOrEqualTo",
                "Value above maxInclusive facet",
              ),
            );
          else if (p === "decimal") {
            needsCompareDecimal = true;
            facetChecks.push(
              `Schema.makeFilter((v) => _compareDecimal(v, ${json(facets.maxInclusive)}) <= 0 || "Value above maxInclusive facet")`,
            );
          } else if (temporalPrimitives.has(p)) {
            facetChecks.push(
              `Schema.makeFilter((v) => v <= ${json(facets.maxInclusive)} || "Value above maxInclusive facet")`,
            );
          }
        }
        if (facets.minExclusive !== undefined) {
          if (isBigInt)
            facetChecks.push(
              `Schema.isGreaterThanBigInt(${parsePrimitive(p, facets.minExclusive) as bigint}n)`,
            );
          else if (isNumber)
            facetChecks.push(
              numBound(
                facets.minExclusive,
                ">",
                "isGreaterThan",
                "Value not above minExclusive facet",
              ),
            );
          else if (p === "decimal") {
            needsCompareDecimal = true;
            facetChecks.push(
              `Schema.makeFilter((v) => _compareDecimal(v, ${json(facets.minExclusive)}) > 0 || "Value not above minExclusive facet")`,
            );
          } else if (temporalPrimitives.has(p)) {
            facetChecks.push(
              `Schema.makeFilter((v) => v > ${json(facets.minExclusive)} || "Value not above minExclusive facet")`,
            );
          }
        }
        if (facets.maxExclusive !== undefined) {
          if (isBigInt)
            facetChecks.push(
              `Schema.isLessThanBigInt(${parsePrimitive(p, facets.maxExclusive) as bigint}n)`,
            );
          else if (isNumber)
            facetChecks.push(
              numBound(
                facets.maxExclusive,
                "<",
                "isLessThan",
                "Value not below maxExclusive facet",
              ),
            );
          else if (p === "decimal") {
            needsCompareDecimal = true;
            facetChecks.push(
              `Schema.makeFilter((v) => _compareDecimal(v, ${json(facets.maxExclusive)}) < 0 || "Value not below maxExclusive facet")`,
            );
          } else if (temporalPrimitives.has(p)) {
            facetChecks.push(
              `Schema.makeFilter((v) => v < ${json(facets.maxExclusive)} || "Value not below maxExclusive facet")`,
            );
          }
        }

        const result = facetChecks.length ? `${base}.check(${facetChecks.join(", ")})` : base;
        return withDocAnnotation(result, t.documentation);
      };

      const attributesSchemaField = (
        attributes: readonly {
          readonly local: string;
          readonly type: string;
          readonly required: boolean;
          readonly documentation?: string;
        }[],
      ): string | undefined => {
        if (!attributes.length) return undefined;
        const attrFields = attributes.map((a) => {
          const base = typeNames.get(a.type)!;
          const expr = a.required ? base : `Schema.optionalKey(${base})`;
          return `${propKey(a.local)}: ${withFieldDocAnnotation(expr, a.documentation)}`;
        });
        const attrSchema = `_strict(Schema.Struct({ ${attrFields.join(", ")} }))`;
        return `$attributes: ${attributes.some((a) => a.required) ? attrSchema : `Schema.optionalKey(${attrSchema})`}`;
      };

      const simpleContentSchemaExpr = (t: Extract<Type, { kind: "simpleContent" }>): string => {
        needsStrict = true;
        const fields = [`$value: ${typeNames.get(t.base)!}`];
        const attrField = attributesSchemaField(t.attributes);
        if (attrField) fields.push(attrField);
        return withDocAnnotation(
          `_strict(Schema.Struct({ ${fields.join(", ")} }))`,
          t.documentation,
        );
      };

      const complexSchemaExpr = (
        t: Extract<Type, { kind: "complex" }>,
        typeName: string,
      ): string => {
        needsStrict = true;
        const attrField = attributesSchemaField(t.attributes);
        if (t.compositor === "choice") {
          if (!t.elements.length) {
            return withDocAnnotation(
              `_strict(Schema.Struct({ ${attrField ?? ""} }))`,
              t.documentation,
            );
          }
          const branches = t.elements.map((e) => {
            const repeated = e.max === "unbounded" || e.max > 1;
            let expr = elementSchemaExpr(e);
            if (repeated) {
              const checks: string[] = [];
              if (e.min > 0) checks.push(`Schema.isMinLength(${e.min})`);
              if (e.max !== "unbounded") checks.push(`Schema.isMaxLength(${e.max})`);
              expr = checks.length
                ? `Schema.Array(${expr}).check(${checks.join(", ")})`
                : `Schema.Array(${expr})`;
            }
            const branchFields = [
              `${propKey(e.local)}: ${withFieldDocAnnotation(expr, e.documentation)}`,
            ];
            if (attrField) branchFields.push(attrField);
            return `_strict(Schema.Struct({ ${branchFields.join(", ")} }))`;
          });
          if (t.elements.some((e) => e.min === 0)) {
            branches.push(`_strict(Schema.Struct({ ${attrField ?? ""} }))`);
          }
          const combined =
            branches.length === 1 ? branches[0]! : `Schema.Union([${branches.join(", ")}])`;
          return withDocAnnotation(combined, t.documentation);
        }
        const fields: string[] = [];
        const members = choiceMembers(t);
        for (const e of t.elements) {
          const repeated = e.max === "unbounded" || e.max > 1;
          let expr = elementSchemaExpr(e);
          if (repeated) {
            const checks: string[] = [];
            if (e.min > 0) checks.push(`Schema.isMinLength(${e.min})`);
            if (e.max !== "unbounded") checks.push(`Schema.isMaxLength(${e.max})`);
            expr = checks.length
              ? `Schema.Array(${expr}).check(${checks.join(", ")})`
              : `Schema.Array(${expr})`;
          }
          if (members.has(e.local) || (e.min === 0 && !repeated)) {
            expr = `Schema.optionalKey(${expr})`;
          }
          fields.push(`${propKey(e.local)}: ${withFieldDocAnnotation(expr, e.documentation)}`);
        }
        if (attrField) fields.push(attrField);
        if (t.any) fields.push(`$any: xmlAny(${json(t.any)})`);
        let expr = `_strict(Schema.Struct({ ${fields.join(", ")} }))`;
        if (t.choices?.length) {
          needsChoices = true;
          const alternatives = t.choices.map((c) =>
            c.alternatives.map((a) => [a.required, a.optional]),
          );
          expr = `_choices<${typeName}>(${expr}, ${JSON.stringify(alternatives)})`;
        }
        return withDocAnnotation(expr, t.documentation);
      };

      const typeDecls: string[] = [];
      for (const id of order) {
        const t = types[id]!;
        const name = typeNames.get(id)!;
        const tsType = typeExpression(t);
        const schemaExpr =
          t.kind === "primitive"
            ? primitiveSchemaExpr(t)
            : t.kind === "simpleContent"
              ? simpleContentSchemaExpr(t)
              : complexSchemaExpr(t, name);
        typeDecls.push(`${formatJsDoc(t.documentation)}export type ${name} = ${tsType};`);
        if (recursive.has(id)) {
          const docProp = t.documentation?.trim()
            ? `, description: ${json(t.documentation.trim())}`
            : "";
          typeDecls.push(
            `export const ${name}: Schema.Codec<${name}> = Schema.suspend(() => ${schemaExpr}).annotate({ identifier: ${json(name)}${docProp} });`,
          );
        } else {
          typeDecls.push(`export const ${name} = ${schemaExpr};`);
        }
      }

      const opDecls: string[] = [];
      for (const { op, inputName, outputName, faultName, faults } of operations) {
        const isOneWay = op.oneWay === true || !op.output;
        const outputDecl = isOneWay
          ? `export type ${outputName} = void;\nexport const ${outputName} = Schema.Void;`
          : `${formatJsDoc(op.output!.documentation)}export type ${outputName} = ${elementType(op.output!)};\n` +
            `export const ${outputName} = ${elementSchemaExpr(op.output!)};`;
        opDecls.push(
          `${formatJsDoc(op.input.documentation)}export type ${inputName} = ${elementType(op.input)};\n` +
            `export const ${inputName} = ${elementSchemaExpr(op.input)};\n` +
            outputDecl,
        );
        const faultBranches = faults.map(({ fault, schemaName }) => {
          opDecls.push(
            `${formatJsDoc(fault.element.documentation)}export type ${schemaName} = ${elementType(fault.element)};\n` +
              `export const ${schemaName} = ${elementSchemaExpr(fault.element)};`,
          );
          return `Schema.Struct({ _tag: Schema.Literal(${json(fault.name)}), value: ${schemaName} })`;
        });
        opDecls.push(
          `export const ${faultName} = ${faultBranches.length ? `Schema.Union([${faultBranches.join(", ")}])` : "Schema.Never"};\n` +
            `export type ${faultName} = typeof ${faultName}.Type;`,
        );
      }

      const helpers: string[] = [];
      if (needsStrict) helpers.push(STRICT_HELPER);
      if (needsChoices) helpers.push(CHOICE_HELPER);
      if (needsXmlString) helpers.push(XML_STRING_HELPER);
      if (needsDecimalKey) helpers.push(DECIMAL_KEY_HELPER);
      if (needsCompareDecimal) helpers.push(COMPARE_DECIMAL_HELPER);
      if (needsDigits) helpers.push(CHECK_DIGITS_HELPER);
      if (needsBase64) helpers.push(BASE64_HELPER);
      if (needsHex) helpers.push(HEX_HELPER);
      if (needsTemporal) helpers.push(TEMPORAL_HELPER);

      const schemaSections = [
        `import { Schema } from "effect";${hasWildcard ? '\nimport { xmlAny, type XmlElement } from "effect-wsdl/runtime";' : ""}`,
        ...(helpers.length ? [helpers.join("\n\n")] : []),
        ...(typeDecls.length ? [typeDecls.join("\n")] : []),
        ...(opDecls.length ? [opDecls.join("\n\n")] : []),
      ];
      const schemas = `${schemaSections.join("\n\n")}\n`;

      const metadata = `import type { Operation, Type } from "effect-wsdl/model";\nexport const types: Readonly<Record<string, Type>> = ${json(types)};\nexport const operations: readonly Operation[] = ${json(port.operations)};\nexport const names: Readonly<Record<string, string>> = Object.fromEntries(${json(operations.map((o) => [o.op.name, o.method]))});\n`;

      // A placeholder address leaves nothing to call, so the endpoint becomes a required option.
      const configType = endpointRequired
        ? "ClientConfig & { readonly endpoint: string }"
        : "ClientConfig";
      const configDefault = endpointRequired ? "" : " = {}";

      const shapeFields = operations.map(({ op, method, inputName, outputName, faultName }) => {
        const isOneWay = op.oneWay === true || !op.output;
        const returnType = isOneWay ? "void" : `S.${outputName}`;
        return `${formatJsDoc(op.documentation, "  ")}  readonly ${typePropKey(method)}: (input: S.${inputName}, options?: InvokeOptions) => Effect.Effect<${returnType}, OperationError<S.${faultName}>>;`;
      });
      const makeFields = operations.map(
        ({ method, inputName, outputName, faultName }, i) =>
          `      ${propKey(method)}: (input: S.${inputName}, options?: InvokeOptions) => invoke(http, operations[${i}]!, types, ${json(endpoint)}, config, input, S.${outputName}, S.${faultName}, options),`,
      );
      const testFields = operations.map(
        ({ method }) =>
          `      ${propKey(method)}: handlers[${json(method)}] ?? (() => Effect.die(new Error(${json(`${clientName}.${method} is not mocked in layerTest`)}))),`,
      );

      const clientImports = [
        'import { Context, Effect, Layer } from "effect";',
        'import { HttpClient } from "effect/http";',
        'import { invoke, type ClientConfig, type InvokeOptions, type OperationError } from "effect-wsdl/runtime";',
        'import { types, operations } from "./metadata.js";',
        'import * as S from "./schemas.js";',
      ];

      const serviceId = `effect-wsdl/${port.service}/${port.name}`;
      const client =
        `${clientImports.join("\n")}\n\n` +
        `export interface ${clientShapeName} {\n${shapeFields.join("\n")}${shapeFields.length ? "\n" : ""}}\n\n` +
        `const make = (config: ${configType}${configDefault}): Effect.Effect<${clientShapeName}, never, HttpClient.HttpClient> =>\n` +
        `  Effect.gen(function* () {\n` +
        `    const http = yield* HttpClient.HttpClient;\n` +
        `    return {\n${makeFields.join("\n")}${makeFields.length ? "\n" : ""}    };\n` +
        `  });\n\n` +
        `${formatJsDoc(port.documentation)}export class ${clientName} extends Context.Service<\n` +
        `  ${clientName},\n` +
        `  ${clientShapeName}\n` +
        `>()(${json(serviceId)}) {\n` +
        `  static readonly make = make;\n` +
        `  static readonly layer = (config: ${configType}${configDefault}) => Layer.effect(${clientName}, make(config));\n` +
        `  static readonly layerTest = (handlers: Partial<${clientShapeName}> = {}) =>\n` +
        `    Layer.succeed(${clientName}, {\n${testFields.join("\n")}${testFields.length ? "\n" : ""}    });\n` +
        `}\n`;

      const mockName = `${clientName}Mock`;
      const mockOperations = operations.map(
        ({ op, method, inputName, outputName, faultName }) =>
          `  readonly ${typePropKey(method)}: { readonly input: S.${inputName}; readonly output: ${op.oneWay === true || !op.output ? "void" : `S.${outputName}`}; readonly fault: S.${faultName} };`,
      );
      const testing =
        `import { makeClientMock } from "effect-wsdl/testing";\n` +
        `import { ${clientName} } from "./client.js";\n` +
        `import { names, operations, types } from "./metadata.js";\n` +
        `import type * as S from "./schemas.js";\n\n` +
        `export interface ${mockName}Operations {\n${mockOperations.join("\n")}\n}\n\n` +
        `/** In-memory SOAP server and client for tests. Import this file only from tests. */\n` +
        `export const ${mockName} = makeClientMock<${mockName}Operations>()({\n` +
        `  layer: (config) => ${clientName}.layer(config),\n` +
        `  clientName: ${json(clientName)},\n` +
        `  service: ${json(port.service)},\n` +
        `  port: ${json(port.name)},\n` +
        `  operations,\n  types,\n  names,\n});\n`;

      const files: Record<string, string> = {
        "schemas.ts": schemas,
        "metadata.ts": metadata,
        "client.ts": client,
        "testing.ts": testing,
        "index.ts":
          'export * from "./schemas.js";\nexport * from "./client.js";\nexport { names } from "./metadata.js";\n',
      };
      files["effect-wsdl.manifest.json"] =
        `${json({ format: 1, generator: version, service: port.service, port: port.name, ...(options.operations || port.diagnostics.length ? { operations: port.operations.map((o) => o.name) } : {}), sources: contract.sources, owned: [...Object.keys(files), "effect-wsdl.manifest.json"].sort() })}\n`;
      return { files };
    },
    catch: (e) =>
      new GenerationError({ message: e instanceof Error ? e.message : "Generation failed" }),
  });
}
