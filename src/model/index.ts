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
  /** WSDL operation this diagnostic disables; absent when it disables the whole port. */
  readonly operation?: string;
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
  readonly default?: string;
  readonly fixed?: string;
  readonly documentation?: string;
}
export interface Attribute extends Name {
  readonly type: string;
  readonly required: boolean;
  readonly default?: string;
  readonly fixed?: string;
  readonly documentation?: string;
}
/**
 * A choice nested in ordered content, normalized to the element combinations it permits.
 * An instance must match at least one alternative: every `required` element is present and
 * no element of the choice outside `required` and `optional` is. Names are XML local names,
 * which are unique within a complex type.
 */
export interface Choice {
  readonly alternatives: readonly {
    readonly required: readonly string[];
    readonly optional: readonly string[];
  }[];
}
/** An `xs:any` particle that ends a sequence. Its content is the `$any` property. */
export interface Wildcard {
  readonly min: number;
  readonly max: number | "unbounded";
  /**
   * Admitted namespaces: every one, a list in which `""` is no namespace, or (`##other`) any
   * namespace except `other`, which never admits elements without a namespace.
   */
  readonly namespace: "##any" | readonly string[] | { readonly other: string };
}
export type Type =
  | {
      readonly kind: "primitive";
      readonly primitive: Primitive;
      readonly enumeration?: readonly string[];
      readonly facets?: Facets;
      readonly documentation?: string;
    }
  | {
      readonly kind: "complex";
      readonly elements: readonly Element[];
      readonly attributes: readonly Attribute[];
      readonly compositor?: "sequence" | "choice" | "all";
      /**
       * Choices nested in the sequence. Their members appear in `elements` in document order,
       * and an element's `min` applies only when an alternative includes it.
       */
      readonly choices?: readonly Choice[];
      /** Wildcard that follows every element. Declared elements take priority over it. */
      readonly any?: Wildcard;
      readonly documentation?: string;
    }
  | {
      readonly kind: "simpleContent";
      readonly base: string;
      readonly attributes: readonly Attribute[];
      readonly documentation?: string;
    };
export interface SoapHeader {
  readonly name: string;
  readonly element: Element;
  readonly mustUnderstand?: boolean;
}
export interface Fault {
  readonly name: string;
  readonly element: Element;
  /** Declared on the portType, but the binding has no matching SOAP fault. */
  readonly unbound?: true;
}
export interface Operation {
  readonly name: string;
  readonly action: string;
  readonly input: Element;
  /** Absent for one-way operations, and for responses whose SOAP Body is declared empty. */
  readonly output?: Element;
  readonly faults: readonly Fault[];
  readonly soapVersion?: "1.1" | "1.2";
  readonly oneWay?: boolean;
  readonly inputHeaders?: readonly SoapHeader[];
  readonly outputHeaders?: readonly SoapHeader[];
  readonly documentation?: string;
}
export interface Port {
  readonly service: string;
  readonly name: string;
  /** The published address, verbatim. */
  readonly endpoint: string;
  /** The published address is not an absolute URL, so callers must supply an endpoint. */
  readonly endpointRequired?: true;
  /** Supported operations. Diagnostics carrying `operation` identify the unsupported ones. */
  readonly operations: readonly Operation[];
  readonly diagnostics: readonly Diagnostic[];
  readonly soapVersion?: "1.1" | "1.2";
  readonly documentation?: string;
}
export interface Contract {
  readonly ports: readonly Port[];
  readonly types: Readonly<Record<string, Type>>;
  readonly sources: readonly { readonly id: string; readonly hash: string }[];
}
export interface Generated {
  readonly files: Readonly<Record<string, string>>;
}
