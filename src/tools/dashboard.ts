/**
 * The printer dashboard (MCP Apps, `@modelcontextprotocol/ext-apps`): show_dashboard opens it, and
 * so does printer_status (`DASHBOARD_META`). The page renders the status from the tool result and
 * then calls printer_status, camera_snapshot and set_light itself for refresh, pictures and the
 * light. Clients without MCP Apps get the same status as text.
 */
import { readFile } from "node:fs/promises";
import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import * as z from "zod/v4";
import { collectStatus, statusText } from "./printers.js";
import { DASHBOARD_META, DASHBOARD_URI, printerArg, READ, result, safe, type ToolEnv } from "./util.js";

let cachedHtml: Promise<string> | undefined;

/**
 * The dashboard page: one HTML file with its script inlined, because hosts block scripts from
 * other origins. Built next to dist/index.js (`npm run build`, `npm run bundle`); run from the
 * sources (tsx, vitest) it is built on first use with esbuild, a devDependency.
 */
export function dashboardHtml(): Promise<string> {
  cachedHtml ??= readFile(new URL("./dashboard.html", import.meta.url), "utf8").catch(async (e: unknown) => {
    if (!import.meta.url.endsWith(".ts")) {
      throw new Error(
        `The dashboard page is missing next to the server (dashboard.html): ${(e as Error).message}. Reinstall the package or run npm run build.`,
      );
    }
    const script = new URL("../../scripts/build-dashboard.ts", import.meta.url);
    const mod = (await import(script.href)) as { buildDashboardHtml: () => Promise<string> };
    return mod.buildDashboardHtml();
  });
  cachedHtml.catch(() => {
    cachedHtml = undefined;
  });
  return cachedHtml;
}

export function registerDashboardTools(env: ToolEnv, known: string[]) {
  const { server } = env;

  registerAppTool(
    server,
    "show_dashboard",
    {
      title: "Printer dashboard",
      description:
        "Bambu Lab: opens the live printer dashboard in the chat: per printer the state, progress, temperatures, AMS spools with colours, errors, a camera picture and the light switch, refreshed on demand or every few seconds. Clients without MCP Apps get the status as text.",
      inputSchema: z.object({
        printer: printerArg(known).optional().describe("Show one printer only. Default: all."),
      }),
      annotations: READ,
      _meta: DASHBOARD_META,
    },
    safe(async ({ printer }, ctx) => {
      const states = await collectStatus(env, printer, { signal: ctx.mcpReq.signal });
      return result(`Printer dashboard opened.\n${statusText(states)}`, {
        printers: states,
        dashboard: true,
      });
    }),
  );

  registerAppResource(
    server,
    "Printer dashboard",
    DASHBOARD_URI,
    {
      title: "Bambu Lab printer dashboard",
      description:
        "Live status of the user's Bambu Lab printers with camera and light (MCP Apps); opened by show_dashboard and printer_status.",
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: RESOURCE_MIME_TYPE, text: await dashboardHtml() }],
    }),
  );
}
