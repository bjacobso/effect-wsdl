import { Effect } from "effect";
import { GenerationError } from "./errors.js";
import type { Contract, Element, Generated, Type } from "./model/index.js";
import { integerRanges, parsePrimitive } from "./runtime/codec.js";
import { selectPort } from "./selection.js";
import { XSD } from "./xml.js";

export const version = "0.1.0-alpha.0";
export interface GenerateOptions {
  readonly service?: string;
  readonly port?: string;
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

const BIGINT_PRIMITIVES = new Set([
  "integer",
  "long",
  "unsignedLong",
  "nonPositiveInteger",
  "negativeInteger",
  "nonNegativeInteger",
  "positiveInteger",
]);

const TEMPORAL_PRIMITIVES = new Set(["date", "dateTime", "time"]);

const FLOAT_PRIMITIVES = new Set(["float", "double"]);

const NUMBER_INT_PRIMITIVES = new Set([
  "byte",
  "short",
  "int",
  "unsignedByte",
  "unsignedShort",
  "unsignedInt",
]);

const BINARY_PRIMITIVES = new Set(["base64Binary", "hexBinary"]);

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

const XML_STRING_HELPER = `const _isXmlString = (value: string): boolean =>
  !/[^\\u0009\\u000A\\u000D\\u0020-\\uD7FF\\uE000-\\uFFFD\\u{10000}-\\u{10FFFF}]/u.test(value);`;

const DECIMAL_KEY_HELPER = `const _decimalKey = (text: string): string => {
  const negative = text.startsWith("-");
  const [a = "", b = ""] = text.replace(/^[+-]/, "").split(".");
  const whole = a.replace(/^0+/, "") || "0";
  const fraction = b.replace(/0+$/, "");
  return \`\${negative && (whole !== "0" || fraction) ? "-" : ""}\${whole}.\${fraction}\`;
};`;

const TEMPORAL_HELPER = `const _isTemporal = (value: string, kind: "date" | "dateTime" | "time"): boolean => {
  const date = "(-?(?:[0-9]{4}|[1-9][0-9]{4,}))-(\\\\d{2})-(\\\\d{2})";
  const time = "(\\\\d{2}):(\\\\d{2}):(\\\\d{2})(\\\\.\\\\d+)?";
  const zone = "(Z|[+-]\\\\d{2}:\\\\d{2})?";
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
  const tz = match.at(-1);
  if (tz && tz !== "Z") {
    const h = Number(tz.slice(1, 3));
    const m = Number(tz.slice(4));
    if (h > 14 || m > 59 || (h === 14 && m !== 0)) return false;
  }
  return true;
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
      };
      for (const op of port.operations) {
        visit(op.input.type);
        visit(op.output.type);
        for (const f of op.faults) visit(f.element.type);
      }
      const types = Object.fromEntries(
        [...reachable].sort().map((id) => [id, contract.types[id]!]),
      );

      const serviceLocal = port.service.slice(port.service.indexOf("}") + 1);
      const clientName = `${pascalCase(serviceLocal)}Client`;
      const clientShapeName = `${clientName}Shape`;

      const allocateMethod = names();
      const allocateExport = names([...globalReserved, clientName, clientShapeName, "names"]);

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
      let needsXmlString = false;
      let needsTemporal = false;
      let needsDecimalKey = false;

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

      const typeExpression = (t: Type): string => {
        if (t.kind === "primitive") {
          if (t.enumeration && t.primitive !== "decimal")
            return [
              ...new Set(t.enumeration.map((v) => tsLiteral(parsePrimitive(t.primitive, v)))),
            ].join(" | ");
          if (t.primitive === "boolean") return "boolean";
          if (BIGINT_PRIMITIVES.has(t.primitive)) return "bigint";
          if (BINARY_PRIMITIVES.has(t.primitive)) return "Uint8Array";
          if (NUMBER_INT_PRIMITIVES.has(t.primitive) || FLOAT_PRIMITIVES.has(t.primitive))
            return "number";
          return "string";
        }
        const fields = t.elements.map((e) => {
          const repeated = e.max === "unbounded" || e.max > 1;
          return `readonly ${typePropKey(e.local)}${e.min === 0 && !repeated ? "?" : ""}: ${repeated ? `ReadonlyArray<${elementType(e)}>` : elementType(e)};`;
        });
        if (t.attributes.length)
          fields.push(
            `readonly $attributes${t.attributes.some((a) => a.required) ? "" : "?"}: { ${t.attributes.map((a) => `readonly ${typePropKey(a.local)}${a.required ? "" : "?"}: ${typeNames.get(a.type)};`).join(" ")} };`,
          );
        return fields.length ? `{ ${fields.join(" ")} }` : "{}";
      };

      const primitiveSchemaExpr = (t: Extract<Type, { kind: "primitive" }>): string => {
        const p = t.primitive;
        if (t.enumeration && p !== "decimal") {
          const parsed: unknown[] = [];
          for (const raw of t.enumeration) {
            const value = parsePrimitive(p, raw);
            if (!parsed.some((existing) => Object.is(existing, value))) parsed.push(value);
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
        if (BINARY_PRIMITIVES.has(p)) return "Schema.Uint8Array";
        if (BIGINT_PRIMITIVES.has(p)) {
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
        if (TEMPORAL_PRIMITIVES.has(p)) {
          needsTemporal = true;
          return `Schema.String.check(Schema.makeFilter((v) => _isTemporal(v, ${json(p)}) || ${json(`Invalid ${p}`)}))`;
        }
        needsXmlString = true;
        return 'Schema.String.check(Schema.makeFilter((v) => _isXmlString(v) || "Invalid XML character"))';
      };

      const complexSchemaExpr = (t: Extract<Type, { kind: "complex" }>): string => {
        needsStrict = true;
        const fields: string[] = [];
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
          } else if (e.min === 0) {
            expr = `Schema.optionalKey(${expr})`;
          }
          fields.push(`${propKey(e.local)}: ${expr}`);
        }
        if (t.attributes.length) {
          const attrFields = t.attributes.map((a) => {
            const base = typeNames.get(a.type)!;
            return `${propKey(a.local)}: ${a.required ? base : `Schema.optionalKey(${base})`}`;
          });
          const attrSchema = `_strict(Schema.Struct({ ${attrFields.join(", ")} }))`;
          fields.push(
            `$attributes: ${t.attributes.some((a) => a.required) ? attrSchema : `Schema.optionalKey(${attrSchema})`}`,
          );
        }
        return `_strict(Schema.Struct({ ${fields.join(", ")} }))`;
      };

      const typeDecls: string[] = [];
      for (const id of order) {
        const t = types[id]!;
        const name = typeNames.get(id)!;
        const tsType = typeExpression(t);
        const schemaExpr = t.kind === "primitive" ? primitiveSchemaExpr(t) : complexSchemaExpr(t);
        typeDecls.push(`export type ${name} = ${tsType};`);
        if (recursive.has(id)) {
          typeDecls.push(
            `export const ${name}: Schema.Codec<${name}> = Schema.suspend(() => ${schemaExpr}).annotate({ identifier: ${json(name)} });`,
          );
        } else {
          typeDecls.push(`export const ${name} = ${schemaExpr};`);
        }
      }

      const opDecls: string[] = [];
      for (const { op, inputName, outputName, faultName, faults } of operations) {
        opDecls.push(
          `export type ${inputName} = ${elementType(op.input)};\n` +
            `export const ${inputName} = ${elementSchemaExpr(op.input)};\n` +
            `export type ${outputName} = ${elementType(op.output)};\n` +
            `export const ${outputName} = ${elementSchemaExpr(op.output)};`,
        );
        const faultBranches = faults.map(({ fault, schemaName }) => {
          opDecls.push(
            `export type ${schemaName} = ${elementType(fault.element)};\n` +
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
      if (needsXmlString) helpers.push(XML_STRING_HELPER);
      if (needsDecimalKey) helpers.push(DECIMAL_KEY_HELPER);
      if (needsTemporal) helpers.push(TEMPORAL_HELPER);

      const schemaSections = [
        'import { Schema } from "effect";',
        ...(helpers.length ? [helpers.join("\n\n")] : []),
        ...(typeDecls.length ? [typeDecls.join("\n")] : []),
        ...(opDecls.length ? [opDecls.join("\n\n")] : []),
      ];
      const schemas = `${schemaSections.join("\n\n")}\n`;

      const metadata = `import type { Operation, Type } from "effect-wsdl/model";\nexport const types: Readonly<Record<string, Type>> = ${json(types)};\nexport const operations: readonly Operation[] = ${json(port.operations)};\nexport const names: Readonly<Record<string, string>> = Object.fromEntries(${json(operations.map((o) => [o.op.name, o.method]))});\n`;

      const shapeFields = operations.map(
        ({ method, inputName, outputName, faultName }) =>
          `  readonly ${typePropKey(method)}: (input: S.${inputName}) => Effect.Effect<S.${outputName}, OperationError<S.${faultName}>>;`,
      );
      const makeFields = operations.map(
        ({ method, inputName, outputName, faultName }, i) =>
          `      ${propKey(method)}: (input: S.${inputName}) => invoke(http, operations[${i}]!, types, ${json(port.endpoint)}, config, input, S.${outputName}, S.${faultName}),`,
      );
      const testFields = operations.map(
        ({ method }) =>
          `      ${propKey(method)}: handlers[${json(method)}] ?? (() => Effect.die(new Error(${json(`${clientName}.${method} is not mocked in layerTest`)}))),`,
      );

      const clientImports = operations.length
        ? [
            'import { Context, Effect, Layer } from "effect";',
            'import { HttpClient } from "effect/http";',
            'import { invoke, type ClientConfig, type OperationError } from "effect-wsdl/runtime";',
            'import { types, operations } from "./metadata.js";',
            'import * as S from "./schemas.js";',
          ]
        : [
            'import { Context, Effect, Layer } from "effect";',
            'import { HttpClient } from "effect/http";',
            'import type { ClientConfig } from "effect-wsdl/runtime";',
          ];

      const serviceId = `effect-wsdl/${port.service}/${port.name}`;
      const client =
        `${clientImports.join("\n")}\n\n` +
        `export interface ${clientShapeName} {\n${shapeFields.join("\n")}${shapeFields.length ? "\n" : ""}}\n\n` +
        `const make = (${operations.length ? "config: ClientConfig = {}" : "_config: ClientConfig = {}"}): Effect.Effect<${clientShapeName}, never, HttpClient.HttpClient> =>\n` +
        `  Effect.gen(function* () {\n` +
        `    ${operations.length ? "const http = yield* HttpClient.HttpClient;" : "yield* HttpClient.HttpClient;"}\n` +
        `    return {\n${makeFields.join("\n")}${makeFields.length ? "\n" : ""}    };\n` +
        `  });\n\n` +
        `export class ${clientName} extends Context.Service<\n` +
        `  ${clientName},\n` +
        `  ${clientShapeName}\n` +
        `>()(${json(serviceId)}) {\n` +
        `  static readonly make = make;\n` +
        `  static readonly layer = (config: ClientConfig = {}) => Layer.effect(${clientName}, make(config));\n` +
        `  static readonly layerTest = (${operations.length ? `handlers: Partial<${clientShapeName}> = {}` : `_handlers: Partial<${clientShapeName}> = {}`}) =>\n` +
        `    Layer.succeed(${clientName}, {\n${testFields.join("\n")}${testFields.length ? "\n" : ""}    });\n` +
        `}\n`;

      const files: Record<string, string> = {
        "schemas.ts": schemas,
        "metadata.ts": metadata,
        "client.ts": client,
        "index.ts":
          'export * from "./schemas.js";\nexport * from "./client.js";\nexport { names } from "./metadata.js";\n',
      };
      files["effect-wsdl.manifest.json"] =
        `${json({ format: 1, generator: version, service: port.service, port: port.name, sources: contract.sources, owned: [...Object.keys(files), "effect-wsdl.manifest.json"].sort() })}\n`;
      return { files };
    },
    catch: (e) =>
      new GenerationError({ message: e instanceof Error ? e.message : "Generation failed" }),
  });
}
