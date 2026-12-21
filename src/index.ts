/**
 * bambulab-mcp-v2 — entry point.
 *
 *   bambulab-mcp-v2            MCP server over stdio (this is what an MCP client starts)
 *   bambulab-mcp-v2 --init     add a printer to the printer list (src/cli.ts)
 *   bambulab-mcp-v2 --check    setup report, exit code 1 when something is missing
 */
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { runCli } from "./cli.js";
import { ConfigError, loadConfig } from "./config.js";
import { createServer } from "./server.js";

async function main() {
  const config = loadConfig();
  const code = await runCli(process.argv.slice(2), { config });
  if (code !== undefined) {
    process.exitCode = code;
    return;
  }
  const handle = serveStdio(() => createServer({ config }));
  const shutdown = () => void handle.close().then(() => process.exit(0));
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  // stdout carries protocol messages only.
  const flags = [config.allowControl && "control", config.allowPrint && "print"].filter(Boolean);
  console.error(
    `[bambulab-mcp-v2] ${config.version} ready on stdio (printers: ${config.printersFile}${flags.length ? `; enabled: ${flags.join(", ")}` : ""})`,
  );
}

main().catch((e) => {
  console.error(e instanceof ConfigError ? `[bambulab-mcp-v2] ${e.message}` : e);
  process.exit(1);
});
