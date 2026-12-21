import { defineConfig } from "tsup";

export default defineConfig({
  entry: { index: "src/index.ts" },
  format: ["esm"],
  target: "node22",
  platform: "node",
  sourcemap: false,
  clean: true,
  banner: { js: "#!/usr/bin/env node" },
});
