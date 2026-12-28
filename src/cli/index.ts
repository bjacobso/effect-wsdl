#!/usr/bin/env node
import { type FSWatcher, realpathSync, watch } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Effect, Result } from "effect";
import { type GenerateOptions, generate, inspect, load, version } from "../index.js";
import { nodeLoader, sourceRoot, sourceUrl } from "../node.js";
import type { Contract, Diagnostic, Location } from "../model/index.js";
import { blockingDiagnostics, type Selection } from "../selection.js";
import { writeOutput } from "./output.js";
import { serveCommand } from "./serve.js";

const help = `effect-wsdl ${version}
Usage:
  effect-wsdl inspect <local.wsdl> [--json]
  effect-wsdl generate <local.wsdl> --out <directory> [--service <expanded-name>] [--port <name>] [--operation <name>] [--skip-unsupported] [--endpoint <url>] [--check] [--watch]
  effect-wsdl serve <local.wsdl> [--port <number>] [--host <addr>] [--prefix <path>] [--endpoint <url>] [--service <expanded-name>] [--port-name <name>] [--operation <name>] [--skip-unsupported]
Options:
  --root <directory>         Allowed local import root (repeatable; defaults to source directory)
  --allow-host <host>        Allow a remote host, including nondefault port (repeatable)
  --allow-private-addresses  Permit internal addresses for explicitly allowed hosts
  --port <number|name>       HTTP listen port for serve (default 3000), or WSDL port name for generate
  --host <addr>              HTTP listen address for serve (default 127.0.0.1)
  --prefix <path>            HTTP route prefix for serve (default /soap)
  --endpoint <url>           Override the published SOAP endpoint for serve or the generated client
  --service <expanded-name>  Select WSDL service ({namespace}LocalName)
  --port-name <name>         Select WSDL port name for serve
  --operation <name>         Generate or serve only these WSDL operation names (repeatable)
  --skip-unsupported         Omit unsupported operations instead of failing generate or serve
  --watch                    Watch source root(s) and regenerate on .wsdl/.xsd changes
  --check                    Verify generated output is up to date without writing
  --help                     Print help
  --version                  Print version
Exit codes: 0 success, 1 contract/I/O failure, 2 usage error, 3 stale output.
Remote access requires --allow-host. Redirects and compressed sources are rejected.
`;

interface LocatedError {
  readonly _tag?: string;
  readonly message: string;
  readonly location?: Location;
}

function isLocatedError(value: unknown): value is LocatedError {
  return (
    typeof value === "object" &&
    value !== null &&
    "message" in value &&
    typeof (value as { message: unknown }).message === "string"
  );
}

function isLocation(value: unknown): value is Location {
  return (
    typeof value === "object" &&
    value !== null &&
    "source" in value &&
    "line" in value &&
    "column" in value &&
    typeof (value as { source: unknown }).source === "string" &&
    typeof (value as { line: unknown }).line === "number" &&
    typeof (value as { column: unknown }).column === "number"
  );
}

export async function formatDiagnostic(error: unknown): Promise<string> {
  if (!isLocatedError(error)) {
    return error instanceof Error ? error.message : "Command failed";
  }
  const tag = typeof error._tag === "string" && error._tag.length > 0 ? error._tag : undefined;
  const header = tag ? `${tag}: ${error.message}` : error.message;
  if (!isLocation(error.location)) return header;

  const { source, line, column } = error.location;
  const isFile = source.startsWith("file:");
  let displayPath = source;
  if (isFile) {
    try {
      displayPath = fileURLToPath(source);
    } catch {
      displayPath = source;
    }
  }
  const lines = [header, `  --> ${displayPath}:${line}:${column}`];

  if (isFile && line >= 1) {
    try {
      const content = await readFile(displayPath, "utf8");
      const sourceLine = content.split(/\r?\n/)[line - 1];
      if (sourceLine !== undefined) {
        const lineNo = String(line);
        const gutter = " ".repeat(lineNo.length);
        const col = Math.max(1, column);
        const prefixLen = Math.min(sourceLine.length, col - 1);
        const caretPrefix =
          sourceLine.slice(0, prefixLen).replace(/[^\t]/g, " ") +
          " ".repeat(Math.max(0, col - 1 - prefixLen));
        lines.push(`${gutter} |`);
        lines.push(`${lineNo} | ${sourceLine}`);
        lines.push(`${gutter} | ${caretPrefix}^`);
      }
    } catch {
      // Source file unreadable; header + location is still printed.
    }
  }
  return lines.join("\n");
}

function loadRoots(source: string, explicitRoots: readonly string[] | undefined): string[] {
  if (explicitRoots && explicitRoots.length > 0) return [...explicitRoots];
  return sourceUrl(source).startsWith("file:") ? [sourceRoot(source)] : [];
}

function portDiagnosticsFor(contract: Contract, selection: Selection): readonly Diagnostic[] {
  const { service, port: portName } = selection;
  const matching = contract.ports.filter(
    (p) =>
      (service === undefined || p.service === service) &&
      (portName === undefined || p.name === portName),
  );
  return matching.length === 1 ? blockingDiagnostics(matching[0]!, selection) : [];
}

const MAX_PRINTED_DIAGNOSTICS = 10;

async function printContractFailure(
  error: unknown,
  contract: Contract,
  selection: Selection,
): Promise<void> {
  const diagnostics = portDiagnosticsFor(contract, selection);
  if (diagnostics.length > 0) {
    for (const d of diagnostics.slice(0, MAX_PRINTED_DIAGNOSTICS)) {
      console.error(
        await formatDiagnostic({
          _tag: d.code,
          message:
            d.operation === undefined ? d.message : `${d.message} (operation ${d.operation})`,
          location: d.location,
        }),
      );
    }
    if (diagnostics.length > MAX_PRINTED_DIAGNOSTICS)
      console.error(
        `... and ${diagnostics.length - MAX_PRINTED_DIAGNOSTICS} more (see inspect --json)`,
      );
    if (diagnostics.every((d) => d.operation !== undefined))
      console.error("Use --operation or --skip-unsupported to continue without these operations");
    return;
  }
  console.error(await formatDiagnostic(error));
}

type PortSummary = ReturnType<typeof inspect>["services"][number]["ports"][number];

/** Operation diagnostics are grouped, since one shared type can disable many operations. */
function describePort(port: PortSummary): string {
  if (port.supported) return port.operations.join(", ");
  const messages = new Map<string, string[]>();
  for (const d of port.diagnostics) {
    const affected = messages.get(d.message) ?? [];
    if (d.operation !== undefined) affected.push(d.operation);
    messages.set(d.message, affected);
  }
  const problems = [...messages].map(([message, operations]) =>
    operations.length ? `${message} (${operations.join(", ")})` : message,
  );
  const total = port.operations.length + port.diagnostics.length;
  return port.operations.length
    ? `${port.operations.length} of ${total} operations supported; ${problems.join("; ")}`
    : problems.join("; ");
}

async function runGenerateOnce(
  source: string,
  out: string,
  roots: readonly string[],
  network: { allowHosts?: readonly string[]; allowPrivateAddresses?: boolean },
  selection: GenerateOptions,
  check: boolean,
): Promise<number> {
  const loaded = await Effect.runPromise(
    load(source).pipe(Effect.provide(nodeLoader(roots, network)), Effect.result),
  );
  if (Result.isFailure(loaded)) {
    console.error(await formatDiagnostic(loaded.failure));
    return 1;
  }
  const generated = await Effect.runPromise(
    generate(loaded.success, selection).pipe(Effect.result),
  );
  if (Result.isFailure(generated)) {
    await printContractFailure(generated.failure, loaded.success, selection);
    return 1;
  }
  const current = await writeOutput(out, generated.success, check);
  if (!current) {
    console.error("Generated output is stale or missing");
    return 3;
  }
  console.error(check ? "Generated output is current" : `Generated client in ${out}`);
  return 0;
}

async function watchGenerate(
  source: string,
  out: string,
  roots: readonly string[],
  network: { allowHosts?: readonly string[]; allowPrivateAddresses?: boolean },
  selection: GenerateOptions,
): Promise<number> {
  const watchRoots = Array.from(new Set(roots.map((r) => resolve(r))));
  if (watchRoots.length === 0) {
    console.error("--watch requires a local WSDL source or at least one --root directory");
    return 2;
  }

  let running = false;
  let pending = false;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let activeRun: Promise<void> = Promise.resolve();

  const execute = async () => {
    if (closed) return;
    if (running) {
      pending = true;
      return;
    }
    running = true;
    try {
      do {
        pending = false;
        try {
          await runGenerateOnce(source, out, roots, network, selection, false);
        } catch (err) {
          console.error(await formatDiagnostic(err));
        }
      } while (pending && !closed);
    } finally {
      running = false;
    }
  };

  const trigger = () => {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      activeRun = execute();
    }, 150);
  };

  activeRun = execute();
  await activeRun;

  const watchers: FSWatcher[] = [];
  const onEvent = (_eventType: string, filename: string | Buffer | null) => {
    if (filename === null || /\.(wsdl|xsd)$/i.test(String(filename))) {
      trigger();
    }
  };

  for (const dir of watchRoots) {
    let watcher: FSWatcher;
    try {
      watcher = watch(dir, { recursive: true }, onEvent);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM") {
        watcher = watch(dir, onEvent);
      } else {
        for (const existing of watchers) existing.close();
        throw err;
      }
    }
    watcher.on("error", (err) => {
      console.error(`Watch error on ${dir}: ${err.message}`);
    });
    watchers.push(watcher);
  }

  console.error(`Watching ${watchRoots.join(", ")} for .wsdl/.xsd changes...`);

  return await new Promise<number>((resolveExit) => {
    const shutdown = () => {
      if (closed) return;
      closed = true;
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      for (const watcher of watchers) watcher.close();
      void activeRun.finally(() => resolveExit(0));
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}

export async function main(args?: readonly string[]): Promise<number> {
  let parsed: ReturnType<typeof argumentsFor>;
  try {
    parsed = argumentsFor(args);
  } catch (e) {
    console.error(e instanceof Error ? e.message : "Invalid arguments");
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    console.log(help);
    return 0;
  }
  if (values.version) {
    console.log(version);
    return 0;
  }
  const [command, source] = positionals;
  if (
    positionals.length !== 2 ||
    !source ||
    !["inspect", "generate", "serve"].includes(command ?? "") ||
    (command === "generate" &&
      (!values.out ||
        values.json ||
        values["port-name"] ||
        values.host ||
        values.prefix ||
        (values.check && values.watch))) ||
    (command === "inspect" &&
      (values.out ||
        values.check ||
        values.watch ||
        values.service ||
        values.port ||
        values["port-name"] ||
        values.host ||
        values.prefix ||
        values.endpoint ||
        values.operation ||
        values["skip-unsupported"])) ||
    (command === "serve" && (values.out || values.check || values.watch || values.json))
  ) {
    console.error(help);
    return 2;
  }

  let listenPort = 3000;
  if (command === "serve" && values.port !== undefined) {
    if (!/^\d+$/.test(values.port)) {
      console.error(`Invalid --port value: ${values.port}`);
      return 2;
    }
    listenPort = Number(values.port);
    if (!Number.isSafeInteger(listenPort) || listenPort < 0 || listenPort > 65535) {
      console.error(`Invalid --port value: ${values.port}`);
      return 2;
    }
  }

  try {
    const roots = loadRoots(source, values.root);
    const network = {
      ...(values["allow-host"] ? { allowHosts: values["allow-host"] } : {}),
      ...(values["allow-private-addresses"] ? { allowPrivateAddresses: true } : {}),
    };

    const generateOptions: GenerateOptions = {
      ...(values.service ? { service: values.service } : {}),
      ...(values.port ? { port: values.port } : {}),
      ...(values.operation ? { operations: values.operation } : {}),
      ...(values["skip-unsupported"] ? { skipUnsupported: true } : {}),
      ...(values.endpoint !== undefined ? { endpoint: values.endpoint } : {}),
    };
    if (command === "generate" && values.watch) {
      return await watchGenerate(source, values.out!, roots, network, generateOptions);
    }

    const result = await Effect.runPromise(
      load(source).pipe(Effect.provide(nodeLoader(roots, network)), Effect.result),
    );
    if (Result.isFailure(result)) {
      if (values.json)
        console.log(
          JSON.stringify({
            version: 1,
            error: {
              code: result.failure._tag,
              message: result.failure.message,
              ...("location" in result.failure ? { location: result.failure.location } : {}),
            },
          }),
        );
      else console.error(await formatDiagnostic(result.failure));
      return 1;
    }

    if (command === "inspect") {
      const summary = inspect(result.success);
      if (values.json) console.log(JSON.stringify(summary, null, 2));
      else
        for (const service of summary.services)
          for (const port of service.ports)
            console.log(`${service.name} / ${port.name}: ${describePort(port)}`);
      return 0;
    }

    if (command === "serve") {
      try {
        return await serveCommand(result.success, {
          port: listenPort,
          ...(values.host !== undefined ? { host: values.host } : {}),
          ...(values.prefix !== undefined ? { prefix: values.prefix } : {}),
          ...(values.endpoint !== undefined ? { endpoint: values.endpoint } : {}),
          ...(values.service !== undefined ? { service: values.service } : {}),
          ...(values["port-name"] !== undefined ? { portName: values["port-name"] } : {}),
          ...(values.operation !== undefined ? { operations: values.operation } : {}),
          ...(values["skip-unsupported"] ? { skipUnsupported: true } : {}),
        });
      } catch (err) {
        await printContractFailure(err, result.success, {
          ...(values.service !== undefined ? { service: values.service } : {}),
          ...(values["port-name"] !== undefined ? { port: values["port-name"] } : {}),
          ...(values.operation !== undefined ? { operations: values.operation } : {}),
          ...(values["skip-unsupported"] ? { skipUnsupported: true } : {}),
        });
        return 1;
      }
    }

    const generated = await Effect.runPromise(
      generate(result.success, generateOptions).pipe(Effect.result),
    );
    if (Result.isFailure(generated)) {
      await printContractFailure(generated.failure, result.success, generateOptions);
      return 1;
    }
    const current = await writeOutput(values.out!, generated.success, values.check ?? false);
    if (!current) {
      console.error("Generated output is stale or missing");
      return 3;
    }
    console.error(
      values.check ? "Generated output is current" : `Generated client in ${values.out}`,
    );
    return 0;
  } catch (e) {
    if (values.json) {
      const message = e instanceof Error ? e.message : "Command failed";
      console.log(JSON.stringify({ version: 1, error: { code: "ResourceError", message } }));
    } else {
      console.error(await formatDiagnostic(e));
    }
    return 1;
  }
}

function argumentsFor(args?: readonly string[]) {
  return parseArgs({
    ...(args !== undefined ? { args: [...args] } : {}),
    allowPositionals: true,
    options: {
      help: { type: "boolean" },
      version: { type: "boolean" },
      json: { type: "boolean" },
      check: { type: "boolean" },
      watch: { type: "boolean" },
      out: { type: "string" },
      service: { type: "string" },
      port: { type: "string" },
      "port-name": { type: "string" },
      host: { type: "string" },
      prefix: { type: "string" },
      endpoint: { type: "string" },
      operation: { type: "string", multiple: true },
      "skip-unsupported": { type: "boolean" },
      root: { type: "string", multiple: true },
      "allow-host": { type: "string", multiple: true },
      "allow-private-addresses": { type: "boolean" },
    },
  });
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isEntrypoint) {
  process.exitCode = await main();
}
