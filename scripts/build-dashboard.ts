/**
 * Builds the printer dashboard into one self-contained HTML file: dashboard/main.ts with the MCP
 * Apps bridge bundled by esbuild and inlined into dashboard/index.html. Hosts run the page in a
 * sandboxed iframe that blocks scripts from other origins, so nothing is loaded from a CDN.
 *
 *   tsx scripts/build-dashboard.ts <out.html>
 *
 * `npm run build` writes dist/dashboard.html, `npm run bundle` build/mcpb/dist/dashboard.html; the
 * server reads the file next to its own module. Run from the sources, src/tools/dashboard.ts calls
 * buildDashboardHtml() itself.
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLACEHOLDER = "/*__DASHBOARD_SCRIPT__*/";

export async function buildDashboardHtml(): Promise<string> {
  const out = await build({
    entryPoints: [path.join(root, "dashboard", "main.ts")],
    bundle: true,
    write: false,
    format: "esm",
    target: "es2022",
    platform: "browser",
    minify: true,
    legalComments: "none",
    logLevel: "silent",
  });
  // An inline script ends at the first "</script", wherever it stands.
  const script = out.outputFiles[0]!.text.replaceAll("</script", "<\\/script");
  const template = await readFile(path.join(root, "dashboard", "index.html"), "utf8");
  if (!template.includes(PLACEHOLDER)) throw new Error(`dashboard/index.html lacks ${PLACEHOLDER}`);
  // A replacer function: the minified code contains "$&" and similar sequences.
  return template.replace(PLACEHOLDER, () => script);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const target = process.argv[2];
  if (!target) {
    console.error("Usage: tsx scripts/build-dashboard.ts <out.html>");
    process.exit(1);
  }
  const html = await buildDashboardHtml();
  await writeFile(target, html);
  console.log(`Dashboard: ${target} (${Math.round(html.length / 1024)} KB)`);
}
