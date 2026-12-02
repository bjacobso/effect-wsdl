export interface Name {
  readonly namespace: string;
  readonly local: string;
}
export interface Location {
  readonly source: string;
  readonly line: number;
  readonly column: number;
}
export interface Diagnostic {
  readonly code: string;
  readonly message: string;
  readonly location: Location;
}
export const expanded = (name: Name): string => `{${name.namespace}}${name.local}`;
export type Primitive =
  | "string"
  | "normalizedString"
  | "token"
  | "language"
  | "NMTOKEN"
  | "Name"
  | "NCName"
  | "ID"
  | "IDREF"
  | "anyURI"
  | "boolean"
  | "byte"
  | "short"
  | "int"
  | "unsignedByte"
  | "unsignedShort"
  | "unsignedInt"
  | "integer"
  | "nonPositiveInteger"
  | "negativeInteger"
  | "nonNegativeInteger"
  | "positiveInteger"
  | "long"
  | "unsignedLong"
  | "decimal"
  | "float"
  | "double"
  | "date"
  | "dateTime"
  | "time"
  | "duration"
  | "gYear"
  | "gYearMonth"
  | "gMonthDay"
  | "gDay"
  | "gMonth"
  | "base64Binary"
  | "hexBinary";
export interface Facets {
  readonly length?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: readonly string[];
  readonly whiteSpace?: "preserve" | "replace" | "collapse";
  readonly minInclusive?: string;
  readonly maxInclusive?: string;
  readonly minExclusive?: string;
  readonly maxExclusive?: string;
  readonly totalDigits?: number;
  readonly fractionDigits?: number;
}
export interface Element extends Name {
  readonly type: string;
  readonly min: number;
  readonly max: number | "unbounded";
  readonly nillable: boolean;
}
export interface Attribute extends Name {
  readonly type: string;
  readonly required: boolean;
}
export type Type =
  | {
      readonly kind: "primitive";
      readonly primitive: Primitive;
      readonly enumeration?: readonly string[];
      readonly facets?: Facets;
    }
  | {
      readonly kind: "complex";
      readonly elements: readonly Element[];
      readonly attributes: readonly Attribute[];
    };
export interface Operation {
  readonly name: string;
  readonly action: string;
  readonly input: Element;
  readonly output: Element;
  readonly faults: readonly { readonly name: string; readonly element: Element }[];
}
export interface Port {
  readonly service: string;
  readonly name: string;
  readonly endpoint: string;
  readonly operations: readonly Operation[];
  readonly diagnostics: readonly Diagnostic[];
}
export interface Contract {
  readonly ports: readonly Port[];
  readonly types: Readonly<Record<string, Type>>;
  readonly sources: readonly { readonly id: string; readonly hash: string }[];
}
export interface Generated {
  readonly files: Readonly<Record<string, string>>;
}
