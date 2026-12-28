import { defineConfig } from "tsdown";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    node: "src/node.ts",
    "runtime/index": "src/runtime/index.ts",
    "model/index": "src/model/index.ts",
    "http-api/index": "src/http-api/index.ts",
    "server/index": "src/server/index.ts",
    "testing/index": "src/testing/index.ts",
    "cli/index": "src/cli/index.ts",
  },
  format: "esm",
  dts: true,
  clean: true,
  fixedExtension: false,
  target: "es2022",
  tsconfig: "tsconfig.build.json",
});
