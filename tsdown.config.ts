import { defineConfig } from "tsdown";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    node: "src/node.ts",
    "runtime/index": "src/runtime/index.ts",
    "runtime/xml-any": "src/runtime/xml-any.ts",
    "model/index": "src/model/index.ts",
    "http-api/index": "src/http-api/index.ts",
    "server/index": "src/server/index.ts",
    "testing/index": "src/testing/index.ts",
    "cli/index": "src/cli/index.ts",
  },
  // Keep `export * as XmlAny` pointing at a real module. Inlined, it becomes one object, and
  // using any function would pull all of them into a consumer's bundle.
  plugins: [
    {
      name: "keep-xml-any-module",
      resolveId: {
        order: "pre",
        handler: (id, importer) =>
          id === "./xml-any.js" && /[\\/]runtime[\\/]index(\.d)?\.ts$/.test(importer ?? "")
            ? { id, external: true }
            : null,
      },
    },
  ],
  format: "esm",
  dts: true,
  clean: true,
  fixedExtension: false,
  target: "es2022",
  tsconfig: "tsconfig.build.json",
});
