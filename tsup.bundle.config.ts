/**
 * Build for the MCPB bundle (`npm run bundle`): one file with every dependency inlined, so the
 * bundle needs no node_modules. The npm package keeps using tsup.config.ts.
 */
import { defineConfig } from "tsup";

export default defineConfig({
  entry: { index: "src/index.ts" },
  outDir: "build/mcpb/dist",
  format: ["esm"],
  target: "node22",
  platform: "node",
  sourcemap: false,
  clean: true,
  noExternal: [/.*/],
  // CommonJS dependencies (mqtt, basic-ftp) inside an ES module bundle still call require().
  banner: {
    js: [
      "#!/usr/bin/env node",
      'import { createRequire as __createRequire } from "node:module";',
      "const require = __createRequire(import.meta.url);",
    ].join("\n"),
  },
});
