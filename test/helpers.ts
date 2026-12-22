/** Test harness: an in-process MCP client against the real server factory, with fake printers and a fake Bambu Studio. */
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { type Config, loadConfig } from "../src/config.js";
import type { RawReport } from "../src/printer/status.js";
import { createServer } from "../src/server.js";
import type { GuiSystem } from "../src/studio/gui.js";
import type { StudioLocation } from "../src/studio/locate.js";
import {
  fakePrinters,
  fakeStudioLocation,
  fakeStudioRunner,
  IDLE_REPORT,
  PRINTERS,
  PRINTING_REPORT,
  writePresets,
} from "./fakes.js";

export interface TestEnv {
  dir: string;
  config: Config;
  printersFile: string;
  studio: StudioLocation;
  cleanup(): Promise<void>;
}

export async function testEnv(
  opts: { env?: Record<string, string>; printers?: Record<string, unknown> | null } = {},
): Promise<TestEnv> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bambulab-mcp-v2-"));
  const printersFile = path.join(dir, "printers.json");
  if (opts.printers !== null) {
    await writeFile(printersFile, JSON.stringify(opts.printers ?? PRINTERS, null, 2));
    if (process.platform !== "win32") await chmod(printersFile, 0o600);
  }
  const studio = fakeStudioLocation(await writePresets(path.join(dir, "studio")));
  const config = loadConfig({ BAMBU_PRINTERS_FILE: printersFile, ...opts.env }, dir);
  return {
    dir,
    config,
    printersFile,
    studio,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

type Block = { type: string; text?: string; data?: string; mimeType?: string };

/** A GUI side that starts nothing; it records what it was asked to do. */
export function fakeGui(platform: NodeJS.Platform = "linux") {
  const ran: string[][] = [];
  const spawned: string[][] = [];
  const system: GuiSystem = {
    platform,
    run: async (command, args) => {
      ran.push([command, ...args]);
      return { code: 0, stdout: "", stderr: "" };
    },
    spawnDetached: async (command, args) => {
      spawned.push([command, ...args]);
      return 4242;
    },
  };
  return { system, ran, spawned };
}

/**
 * The rules every tool result keeps (`result()` and `safe()` in src/tools/util.ts), checked on each
 * call a test makes: results with images carry no `structuredContent`, `structuredContent.message`
 * mirrors the text, no handler failed in a way `safe()` could only report as "Unexpected error", and
 * no access code of the fake printer list leaks into a result.
 */
function assertResultContract(
  tool: string,
  r: { text: string; images: Block[]; data: Record<string, unknown> | undefined },
) {
  const where = `${tool}: `;
  if (r.images.length && r.data !== undefined)
    throw new Error(`${where}a result with images carries structuredContent.`);
  if (r.data !== undefined && r.data.message !== r.text) {
    throw new Error(`${where}structuredContent.message differs from the text.`);
  }
  if (r.text.includes("Unexpected error")) throw new Error(`${where}${r.text}`);
  const all = r.text + JSON.stringify(r.data ?? {});
  for (const p of Object.values(PRINTERS)) {
    if (all.includes(p.access_code)) throw new Error(`${where}leaks an access code.`);
  }
}

export interface ConnectOptions {
  apps?: boolean;
  reports?: Record<string, RawReport | Error>;
  studio?: StudioLocation | null;
  runner?: ReturnType<typeof fakeStudioRunner>;
  /** Slice with the real Bambu Studio (smoke test); pass its location as `studio`. */
  realRunner?: boolean;
  gui?: ReturnType<typeof fakeGui>;
  /** Connect with protocol revision 2026-07-28 through the entry `src/index.ts` uses. */
  modern?: boolean;
  /** The client can follow tasks (needs `modern`). */
  tasks?: TasksClientExtension;
  /** The client declares form elicitation and answers every dialog with this. */
  elicit?: (message: string) => {
    action: "accept" | "decline" | "cancel";
    content?: { confirm: boolean };
  };
}

/** `apps`: the client announces MCP Apps (the io.modelcontextprotocol/ui extension), as Claude does. */
export async function connect(t: TestEnv, opts: ConnectOptions = {}) {
  const printers = fakePrinters(opts.reports ?? { a1: PRINTING_REPORT, a1mini: IDLE_REPORT });
  const runner = opts.runner ?? fakeStudioRunner();
  const gui = opts.gui ?? fakeGui();
  const server = createServer({
    config: t.config,
    printers: printers.client,
    locateStudio: async () => (opts.studio === null ? undefined : (opts.studio ?? t.studio)),
    runStudio: opts.realRunner ? undefined : runner.runner,
    guiSystem: gui.system,
  });
  const client = new Client(
    { name: "test", version: "1.0.0" },
    {
      capabilities: {
        ...(opts.apps
          ? { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } }
          : {}),
        ...(opts.elicit ? { elicitation: { form: {} } } : {}),
      },
      ...(opts.modern ? { versionNegotiation: { mode: "auto" as const } } : {}),
      ...(opts.tasks ? { extensions: [opts.tasks] } : {}),
    },
  );
  const { elicit } = opts;
  if (elicit)
    client.setRequestHandler("elicitation/create", async (req) =>
      elicit((req.params as { message: string }).message),
    );
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  if (opts.modern) serveStdio(() => server, { transport: serverSide });
  else await server.connect(serverSide);
  await client.connect(clientSide);
  return {
    client,
    printers,
    runner,
    gui,
    async call(name: string, args: Record<string, unknown> = {}) {
      const res = await client.callTool({ name, arguments: args });
      const content = (res.content ?? []) as Block[];
      const text = content
        .filter((c) => c.type === "text")
        .map((c) => c.text)
        .join("\n");
      const images = content.filter((c) => c.type === "image");
      const data = res.structuredContent as Record<string, unknown> | undefined;
      assertResultContract(name, { text, images, data });
      return { isError: res.isError === true, text, images, data };
    },
    async close() {
      await client.close();
      await server.close();
    },
  };
}

export type Connected = Awaited<ReturnType<typeof connect>>;
