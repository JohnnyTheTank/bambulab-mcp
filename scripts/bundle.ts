/**
 * Builds the MCPB bundle for one-click install in Claude Desktop:
 *
 *   npm run bundle   →   build/bambulab-mcp-v2-X.Y.Z.mcpb
 *
 * The folder build/mcpb/ is what goes into the bundle: manifest.json, icon.png, a minimal
 * package.json (ES module type and the version the server reports) and dist/index.js with every
 * dependency inlined (tsup.bundle.config.ts), so the bundle needs no node_modules, and dist/dashboard.html,
 * the printer dashboard with the MCP Apps bridge inlined (scripts/build-dashboard.ts).
 */
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stage = path.join(root, "build", "mcpb");

/**
 * Runs the command-line tool of an installed devDependency (the mcpb CLI that validates the
 * manifest and packs the folder is one, so its version is in package-lock.json). The script that
 * node_modules/.bin links to is run with this Node: on Windows, .bin holds .cmd wrappers, and
 * execFileSync without a shell refuses those (npx.cmd too).
 */
async function run(pkgName: string, command: string, args: string[]) {
  const dir = path.join(root, "node_modules", ...pkgName.split("/"));
  const { bin } = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8"));
  const script = typeof bin === "string" ? bin : bin?.[command];
  if (!script) throw new Error(`${pkgName} has no command "${command}"; run npm ci.`);
  execFileSync(process.execPath, [path.join(dir, script), ...args], { cwd: root, stdio: "inherit" });
}

const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const manifest = JSON.parse(await readFile(path.join(root, "manifest.json"), "utf8"));
if (manifest.version !== pkg.version) {
  console.error(`manifest.json has version ${manifest.version}, package.json ${pkg.version}.`);
  process.exit(1);
}

await rm(stage, { recursive: true, force: true });
await run("tsup", "tsup", ["--config", "tsup.bundle.config.ts"]);
await run("tsx", "tsx", ["scripts/build-dashboard.ts", path.join(stage, "dist", "dashboard.html")]);
await copyFile(path.join(root, "manifest.json"), path.join(stage, "manifest.json"));
await copyFile(path.join(root, "assets", "icon.png"), path.join(stage, "icon.png"));
await writeFile(
  path.join(stage, "package.json"),
  `${JSON.stringify({ name: pkg.name, version: pkg.version, type: "module", private: true, license: pkg.license }, null, 2)}\n`,
);
await copyFile(path.join(root, "LICENSE"), path.join(stage, "LICENSE"));

const out = path.join(root, "build", `${pkg.name}-${pkg.version}.mcpb`);
await mkdir(path.dirname(out), { recursive: true });
await rm(out, { force: true });
await run("@anthropic-ai/mcpb", "mcpb", ["pack", stage, out]);
console.log(`\nBundle: ${out}`);
