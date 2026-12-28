import { readFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { rolldown } from "rolldown";
import { describe, expect, it } from "vitest";

interface ExportEntry {
  readonly types?: string;
  readonly import?: string;
}

interface PackageJson {
  readonly exports: Readonly<Record<string, ExportEntry | string>>;
}

const repoRoot = resolve(import.meta.dirname, "..");
const nodeBuiltinSet = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);
const NODE_BUILTIN_PATTERN = new RegExp(
  `\\bfrom\\s+["']node:|[\\s(]require\\(["'](?:node:)?(?:${builtinModules.join("|")})["']\\)`,
);

const NODE_ONLY_SUBPATHS = new Set(["./node", "./package.json"]);

describe("browser bundle verification", () => {
  it("bundles every browser-safe public entrypoint (including root) with rolldown (platform: browser) with zero Node built-ins or warnings", async () => {
    const pkg = JSON.parse(
      await readFile(resolve(repoRoot, "package.json"), "utf8"),
    ) as PackageJson;
    const browserExports = Object.entries(pkg.exports).filter(
      ([subpath]) => !NODE_ONLY_SUBPATHS.has(subpath),
    );
    expect(browserExports.map(([subpath]) => subpath)).toContain(".");
    expect(browserExports.length).toBeGreaterThan(0);

    for (const [subpath, target] of browserExports) {
      const entry = target as ExportEntry;
      const entryFile = resolve(repoRoot, entry.import!);

      const warnings: string[] = [];
      const bundle = await rolldown({
        input: entryFile,
        platform: "browser",
        external: [/^effect(\/.*)?$/],
        onwarn: (warning) => {
          warnings.push(warning.message);
        },
      });
      try {
        const { output } = await bundle.generate({ format: "esm" });
        expect(warnings, `rolldown warnings for ${subpath}`).toEqual([]);
        const chunks = output.filter((item) => item.type === "chunk");
        expect(chunks).toHaveLength(1);

        const chunk = chunks[0]!;
        const nodeModuleIds = chunk.moduleIds.filter(
          (id) => id.startsWith("node:") || nodeBuiltinSet.has(id),
        );
        expect(nodeModuleIds, `Node built-in inputs for ${subpath}`).toEqual([]);
        const nodeImports = chunk.imports.filter(
          (imp) => imp.startsWith("node:") || nodeBuiltinSet.has(imp),
        );
        expect(nodeImports, `Node built-in imports for ${subpath}`).toEqual([]);
        expect(chunk.code, `Node built-in reference in bundle for ${subpath}`).not.toMatch(
          NODE_BUILTIN_PATTERN,
        );
        expect(chunk.code, `Buffer usage in bundle for ${subpath}`).not.toMatch(/\bBuffer\./);
      } finally {
        await bundle.close();
      }
    }
  }, 30_000);

  it("shakes XmlAny per function, and entirely when unused", async () => {
    const bundle = async (code: string) => {
      const built = await rolldown({
        input: "virtual",
        external: [/^effect(\/.*)?$/],
        plugins: [
          {
            name: "virtual",
            resolveId: (id) => (id === "virtual" ? id : null),
            load: (id) => (id === "virtual" ? code : null),
          },
        ],
      });
      try {
        return (await built.generate({ format: "esm" })).output[0].code;
      } finally {
        await built.close();
      }
    };
    const runtime = JSON.stringify(resolve(repoRoot, "dist/runtime/index.js"));
    const unused = await bundle(`export { rawSoapHeader } from ${runtime};`);
    expect(unused).not.toContain("Invalid XML name");
    const element = await bundle(
      `import { XmlAny } from ${runtime}; export const box = XmlAny.element("Box");`,
    );
    expect(element).toContain("Invalid XML name");
    expect(element).not.toContain("Unterminated");
  });

  it("loads, inspects, and runs a SOAP client/server round-trip in a browser bundle with no Node globals", async () => {
    const ordersWsdl = await readFile(resolve(repoRoot, "test/fixtures/orders.wsdl"), "utf8");
    const virtualEntry = resolve(repoRoot, "__virtual_browser_wsdl_test__.js");
    const built = await rolldown({
      input: virtualEntry,
      platform: "browser",
      plugins: [
        {
          name: "virtual-entry",
          resolveId(id) {
            if (id === virtualEntry) return id;
            return null;
          },
          load(id) {
            if (id === virtualEntry) {
              return `
import { Effect } from "effect";
import { inspect, load, makeClient, memoryLoader } from "./dist/index.js";
import { makeSoapServer } from "./dist/server/index.js";

export const run = (wsdlText) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const contract = yield* load("memory:///orders.wsdl").pipe(
        Effect.provide(memoryLoader({ "memory:///orders.wsdl": wsdlText })),
      );
      const summary = inspect(contract);
      const server = yield* makeSoapServer(contract, {
        GetOrder: (input) =>
          Effect.succeed({ orderId: input.orderId, status: "shipped", total: "12.34" }),
      });
      const client = yield* makeClient(contract, { endpoint: "http://browser.test/soap" }).pipe(
        Effect.provide(server.toHttpClientLayer()),
      );
      const response = yield* client.call("GetOrder", { orderId: "42" });
      return { service: summary.services[0].name, response };
    }),
  );
`;
            }
            return null;
          },
        },
      ],
    });
    let code: string;
    try {
      const { output } = await built.generate({ format: "iife", name: "wsdlBrowserTest" });
      code = output.find((item) => item.type === "chunk")!.code;
    } finally {
      await built.close();
    }
    const api = runInNewContext(`${code}; wsdlBrowserTest`, {
      crypto,
      TextEncoder,
      TextDecoder,
      URL,
      URLSearchParams,
      Headers,
      Request,
      Response,
      AbortController,
      AbortSignal,
      DOMException,
      setTimeout,
      clearTimeout,
      queueMicrotask,
      structuredClone,
    }) as {
      run: (wsdl: string) => Promise<{
        service: string;
        response: { orderId: string; status: string; total: string };
      }>;
    };
    const result = await api.run(ordersWsdl);
    expect(result).toEqual({
      service: "{urn:orders}Orders",
      response: { orderId: "42", status: "shipped", total: "12.34" },
    });
  }, 30_000);
});
