/**
 * Calls one tool of the server in-process and prints the result. For development:
 *
 *   npx tsx scripts/call.ts check_setup
 *   npx tsx scripts/call.ts camera_snapshot '{"printer":"a1"}' --images /tmp/out
 *
 * Uses the same environment variables as the server. Images are written to --images <dir>.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { loadConfig } from "../src/config.js";
import { createServer } from "../src/server.js";

const [tool, json, ...rest] = process.argv.slice(2);
if (!tool) {
  console.error("Usage: npx tsx scripts/call.ts <tool> ['<json arguments>' | @file.json] [--images <dir>]");
  process.exit(1);
}
const imagesDir = rest[0] === "--images" ? rest[1] : undefined;
const raw = json?.startsWith("@") ? await readFile(json.slice(1), "utf8") : json;
const args = raw && raw !== "--images" ? JSON.parse(raw) : {};

const server = createServer({ config: loadConfig() });
const client = new Client({ name: "call-script", version: "1.0.0" });
const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
await server.connect(serverSide);
await client.connect(clientSide);

if (tool === "--list") {
  for (const t of (await client.listTools()).tools) console.log(`${t.name}: ${t.description}`);
} else {
  // Slicing and wait_for_print take longer than the client's default limit of one minute.
  const res = await client.callTool(
    { name: tool, arguments: args },
    { timeout: 65 * 60_000, onprogress: (p) => console.error(p.message ?? `${p.progress}/${p.total}`) },
  );
  let n = 0;
  for (const block of (res.content ?? []) as {
    type: string;
    text?: string;
    data?: string;
    mimeType?: string;
  }[]) {
    if (block.type === "text") console.log(block.text);
    else if (block.type === "image" && block.data) {
      n++;
      if (imagesDir) {
        await mkdir(imagesDir, { recursive: true });
        const file = path.join(imagesDir, `${tool}-${n}.${block.mimeType === "image/jpeg" ? "jpg" : "png"}`);
        await writeFile(file, Buffer.from(block.data, "base64"));
        console.log(`[image ${n}: ${file}]`);
      } else
        console.log(
          `[image ${n}: ${Math.round((block.data.length * 3) / 4 / 1024)} kB, pass --images <dir> to save]`,
        );
    }
  }
  if (res.isError) console.log("(isError)");
}
await client.close();
await server.close();
