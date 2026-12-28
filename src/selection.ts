import type { Contract, Diagnostic, Port } from "./model/index.js";

export interface Selection {
  readonly service?: string;
  readonly port?: string;
  /** Use only these original WSDL operation names. Defaults to every operation. */
  readonly operations?: readonly string[];
  /** Omit unsupported operations instead of rejecting a port that contains any. */
  readonly skipUnsupported?: boolean;
}

/** The diagnostics that prevent a selection from using this port. */
export function blockingDiagnostics(port: Port, options: Selection): readonly Diagnostic[] {
  return port.diagnostics.filter(
    (d) =>
      d.operation === undefined ||
      (options.operations ? options.operations.includes(d.operation) : !options.skipUnsupported),
  );
}

const describe = (d: Diagnostic): string =>
  d.operation === undefined ? d.message : `${d.message} (operation ${d.operation})`;

/** Shared by source generation, runtime clients, and HTTP reflection. */
export function selectPort(contract: Contract, options: Selection): Port {
  const matching = contract.ports.filter(
    (p) =>
      (!options.service || p.service === options.service) &&
      (!options.port || p.name === options.port),
  );
  const supported = matching.filter((p) => !blockingDiagnostics(p, options).length);
  if (!supported.length) {
    const blocking = matching.flatMap((p) => blockingDiagnostics(p, options));
    const shown = blocking.slice(0, 10).map(describe).join("; ");
    throw new Error(
      blocking.length > 10
        ? `${shown}; and ${blocking.length - 10} more`
        : shown || "No matching service/port",
    );
  }
  if (supported.length !== 1)
    throw new Error("Ambiguous service/port; select service and port explicitly");
  const port = supported[0]!;
  const requested = options.operations;
  if (requested) {
    const available = new Set(port.operations.map((o) => o.name));
    if (
      !requested.length ||
      new Set(requested).size !== requested.length ||
      requested.some((name) => !available.has(name))
    ) {
      const unknown = requested.filter((name) => !available.has(name));
      throw new Error(
        `Operation allowlist must be nonempty, unique, and contain known WSDL names${unknown.length ? `; unknown: ${unknown.join(", ")}` : ""}`,
      );
    }
    return { ...port, operations: port.operations.filter((o) => requested.includes(o.name)) };
  }
  if (!port.operations.length) throw new Error("Selected port has no supported operations");
  return port;
}
