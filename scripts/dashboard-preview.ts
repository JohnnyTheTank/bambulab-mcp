/**
 * The printer dashboard in a plain browser, for working on dashboard/: a minimal MCP Apps host
 * (AppBridge from @modelcontextprotocol/ext-apps) around the page, with tool calls going to the
 * server in-process.
 *
 *   npx tsx scripts/dashboard-preview.ts [port]          fake printers (test/fakes.ts)
 *   npx tsx scripts/dashboard-preview.ts [port] --real   your printers from the printer list
 *
 *   →   http://localhost:5179/?theme=dark
 *
 * The page is rebuilt on every load. With --real, the light button really switches the light.
 */
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { build } from "esbuild";
import { loadConfig } from "../src/config.js";
import type { RawReport } from "../src/printer/status.js";
import { createServer } from "../src/server.js";
import { fakePrinters, IDLE_REPORT, PRINTERS, PRINTING_REPORT } from "../test/fakes.js";
import { buildDashboardHtml } from "./build-dashboard.js";

const real = process.argv.includes("--real");
const port = Number(process.argv.slice(2).find((a) => /^\d+$/.test(a)) ?? 5179);

const HOST_SCRIPT = `
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
const q = new URLSearchParams(location.search);
const theme = q.get("theme") === "dark" ? "dark" : "light";
document.body.className = theme;
const log = (m) => { const li = document.createElement("li"); li.textContent = m; document.getElementById("log").prepend(li); };
const call = async (name, args) => (await fetch("/call", { method: "POST", body: JSON.stringify({ name, arguments: args }) })).json();
const frame = document.getElementById("frame");
frame.addEventListener("load", async () => {
  const bridge = new AppBridge(null, { name: "preview", version: "1" },
    { serverTools: {}, openLinks: {} },
    { hostContext: { theme, displayMode: "inline", availableDisplayModes: ["inline"], platform: "web" } });
  bridge.oncalltool = async (params) => { log("tools/call " + params.name + " " + JSON.stringify(params.arguments)); return call(params.name, params.arguments); };
  bridge.onsizechange = ({ height }) => { if (height) frame.style.height = height + "px"; };
  bridge.oninitialized = async () => {
    const args = q.get("printer") ? { printer: q.get("printer") } : {};
    bridge.sendToolInput({ arguments: args });
    bridge.sendToolResult(await call("show_dashboard", args));
  };
  await bridge.connect(new PostMessageTransport(frame.contentWindow, frame.contentWindow));
});
frame.src = "/dashboard.html";
`;

const HOST_PAGE = (
  script: string,
) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Dashboard preview</title>
<style>
body { margin: 24px auto; max-width: 900px; font: 13px system-ui; }
body.dark { background: #1a1a18; color: #ddd; }
iframe { width: 100%; height: 500px; border: 0; display: block; }
ul { color: #888; font: 11px ui-monospace, monospace; padding-left: 16px; }
</style>
<iframe id="frame" sandbox="allow-scripts allow-same-origin"></iframe><ul id="log"></ul>
<script type="module">${script}</script>`;

/** A paused P2S: an AMS with sensors, and an error whose text comes from the installed Bambu Studio. */
const PAUSED_REPORT: RawReport = {
  ...PRINTING_REPORT,
  gcode_state: "PAUSE",
  subtask_name: "raspberry-pi-case",
  mc_percent: 71,
  layer_num: 118,
  total_layer_num: 166,
  mc_remaining_time: 54,
  nozzle_temper: 218,
  nozzle_target_temper: 220,
  hms: [{ attr: 0x07002000, code: 0x00020001 }],
  ams: {
    tray_now: "0",
    ams: [
      {
        id: "0",
        humidity: "4",
        humidity_raw: "24",
        temp: "27.4",
        tray: [
          ["PLA", "PLA Basic", "0A2CA5FF", 0],
          ["PLA", "PLA Matte", "F55A74FF", 62],
          ["PETG", "PETG HF", "FFFFFFFF", 88],
          ["PLA-S", "Support for PLA", "C0DF16FF", 40],
        ].map(([type, name, color, remain], i) => ({
          id: String(i),
          tray_type: String(type),
          tray_sub_brands: String(name),
          tray_color: String(color),
          tag_uid: "A1B2C3D4E5F60708",
          remain: Number(remain),
        })),
      },
    ],
  },
};

let config = loadConfig();
let printers = undefined as ReturnType<typeof fakePrinters>["client"] | undefined;
if (!real) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bambulab-preview-"));
  const file = path.join(dir, "printers.json");
  await writeFile(
    file,
    JSON.stringify({
      ...PRINTERS,
      p2s: { ...PRINTERS.x1c, model: "P2S", serial: "22E-FAKE" },
      x1c: undefined,
    }),
  );
  config = loadConfig({ BAMBU_PRINTERS_FILE: file });
  printers = fakePrinters({
    a1: PRINTING_REPORT,
    a1mini: { ...IDLE_REPORT, hms: [] },
    p2s: PAUSED_REPORT,
  }).client;
}
const server = createServer({ config, printers });
const client = new Client(
  { name: "dashboard-preview", version: "1" },
  {
    capabilities: {
      extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } },
    },
  },
);
const [a, b] = InMemoryTransport.createLinkedPair();
await server.connect(b);
await client.connect(a);

const hostScript = (
  await build({
    stdin: { contents: HOST_SCRIPT, resolveDir: process.cwd(), loader: "js" },
    bundle: true,
    write: false,
    format: "esm",
  })
).outputFiles[0]!.text;

createHttpServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html" }).end(HOST_PAGE(hostScript));
    } else if (url.pathname === "/dashboard.html") {
      res.writeHead(200, { "content-type": "text/html" }).end(await buildDashboardHtml());
    } else if (url.pathname === "/call" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { name, arguments: args } = JSON.parse(body);
      const result = await client.callTool({ name, arguments: args });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
    } else {
      res.writeHead(404).end();
    }
  } catch (e) {
    res.writeHead(500).end(String(e));
  }
}).listen(port, () =>
  console.log(
    `Dashboard preview: http://localhost:${port}/ (${real ? config.printersFile : "fake printers"})`,
  ),
);
