#!/usr/bin/env node
/**
 * Smoke test: starts the server the way an MCP client does, lists its tools,
 * reads the status of every printer, counts the files on its SD card, slices a 20 mm
 * cube for it and saves one camera picture per printer. It does not switch the light
 * and sends nothing to a printer.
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

// A 20 mm cube to slice.
const corners = [[0, 0, 0], [20, 0, 0], [20, 20, 0], [0, 20, 0], [0, 0, 20], [20, 0, 20], [20, 20, 20], [0, 20, 20]];
const faces = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]];
const cube = join(outDir, "cube.stl");
writeFileSync(
  cube,
  `solid cube\n${faces.map((face) => `facet normal 0 0 0\nouter loop\n${face.map((i) => `vertex ${corners[i].join(" ")}\n`).join("")}endloop\nendfacet\n`).join("")}endsolid cube\n`,
);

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
  const sliced = await client.callTool({ name: "slice_model", arguments: { printer: name, file: cube } });
  if (sliced.isError) failed = true;
  console.log(`slice ${name}: ${sliced.isError ? "ERROR " : ""}${sliced.content[0]?.text}`);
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
