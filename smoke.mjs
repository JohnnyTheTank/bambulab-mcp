#!/usr/bin/env node
/**
 * Smoke test: starts the server the way an MCP client does, lists its tools,
 * reads the status of every printer, counts the files on its SD card and saves one
 * camera picture per printer. It does not switch the light.
 *
 *   node smoke.mjs [folder for the pictures]
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = process.argv[2] || join(tmpdir(), "bambu-status-smoke");
mkdirSync(outDir, { recursive: true });

const client = new Client({ name: "smoke", version: "1.0.0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(here, "server.js")] }));

console.log("instructions:", client.getInstructions());
const { tools } = await client.listTools();
console.log("tools:", tools.map((t) => t.name).join(", "));
console.log("schema size:", JSON.stringify(tools).length, "characters");

const status = await client.callTool({ name: "printer_status", arguments: {} });
console.log("status:", status.isError ? "ERROR" : "ok");
console.log(JSON.stringify(JSON.parse(status.content[0].text), null, 2));

let failed = Boolean(status.isError);
for (const name of Object.keys(JSON.parse(status.content[0].text))) {
  const files = await client.callTool({ name: "list_files", arguments: { printer: name } });
  if (files.isError) {
    failed = true;
    console.log(`files ${name}: ERROR ${files.content[0]?.text}`);
  } else {
    const folders = JSON.parse(files.content[0].text);
    console.log(`files ${name}: ${Object.entries(folders).map(([folder, list]) => `${folder} ${list.length}`).join(", ")}`);
  }
  const shot = await client.callTool({ name: "camera_snapshot", arguments: { printer: name } });
  const image = shot.content.find((c) => c.type === "image");
  if (!image) {
    failed = true;
    console.log(`camera ${name}: ERROR ${shot.content[0]?.text}`);
    continue;
  }
  const file = join(outDir, `${name}.jpg`);
  writeFileSync(file, Buffer.from(image.data, "base64"));
  console.log(`camera ${name}: ${file} (${Math.round(image.data.length * 0.75 / 1024)} kB)`);
}

await client.close();
process.exit(failed ? 1 : 0);
