import { readFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import { resolve } from "node:path";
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

// Root "." currently re-exports nodeLoader (Node fs/http/dns/net); browser-safe subpaths are verified here.
const NODE_ONLY_SUBPATHS = new Set([".", "./node", "./package.json"]);

describe("browser bundle verification", () => {
  it("bundles every browser-safe public entrypoint with rolldown (platform: browser) with zero Node built-ins or warnings", async () => {
    const pkg = JSON.parse(
      await readFile(resolve(repoRoot, "package.json"), "utf8"),
    ) as PackageJson;
    const browserExports = Object.entries(pkg.exports).filter(
      ([subpath]) => !NODE_ONLY_SUBPATHS.has(subpath),
    );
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
});
