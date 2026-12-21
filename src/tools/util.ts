/** Shared helpers for tool handlers: environment, results, errors, annotations. */
import type { CallToolResult, McpServer, ServerContext } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { Config } from "../config.js";
import { explainPrinterError, UserError } from "../errors.js";
import type { PrinterClient } from "../printer/client.js";
import { getPrinter, PRINTER_NAME, type PrinterEntry } from "../printers.js";
import type { GuiSystem } from "../studio/gui.js";
import type { StudioLocation } from "../studio/locate.js";
import type { PresetLibrary } from "../studio/presets.js";
import type { StudioRunner } from "../studio/slicer.js";

export interface ToolEnv {
  server: McpServer;
  config: Config;
  /** Talks to the printers; a fake in tests. */
  printers: PrinterClient;
  /** Bambu Studio; rejects with a UserError that says how to install it. */
  studio: () => Promise<StudioLocation>;
  /** Bambu Studio's presets with the user's saved ones; read once per server. */
  presets: () => Promise<PresetLibrary>;
  /** Starts Bambu Studio's command line; a fake in tests. */
  runStudio?: StudioRunner;
  /** The operating-system side of Bambu Studio's window; a fake in tests. */
  guiSystem?: GuiSystem;
}

/**
 * Annotation presets. The tools reach only the printers in the user's own list and local files,
 * so `openWorldHint` is false.
 */
export const READ = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;
/** Changes something; calling it again does more (e.g. opens one more window). */
export const WRITE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;
/** Changes something; calling it again with the same input leaves the same state. */
export const WRITE_IDEMPOTENT = { ...WRITE, idempotentHint: true } as const;
/** Loses something or acts physically on a print: stop a print, delete a file, start a print. */
export const DESTRUCTIVE = { ...WRITE, destructiveHint: true } as const;

/** The page of the interactive printer dashboard (MCP Apps), served by src/tools/dashboard.ts. */
export const DASHBOARD_URI = "ui://bambulab-mcp-v2/dashboard.html";

/** `_meta` of a tool whose result the host shows in the dashboard. Hosts without MCP Apps ignore it. */
export const DASHBOARD_META = { ui: { resourceUri: DASHBOARD_URI } };

export type Image = { data: string; mimeType: string; caption?: string };

export function text(t: string, extra: Partial<CallToolResult> = {}): CallToolResult {
  return { content: [{ type: "text", text: t }], ...extra };
}

/**
 * A tool result: readable text for the model, the same facts as `structuredContent`, and images.
 *
 * Some clients hand the model only `structuredContent` when a result has it and drop the content
 * blocks. The text is therefore mirrored into `structuredContent.message`, and results that carry
 * images come without `structuredContent`, so the images always arrive.
 */
export function result(message: string, data: Record<string, unknown>, images: Image[] = []): CallToolResult {
  if (images.length === 0) {
    return { content: [{ type: "text", text: message }], structuredContent: { ...data, message } };
  }
  const content: CallToolResult["content"] = [{ type: "text", text: message }];
  for (const img of images) {
    if (img.caption) content.push({ type: "text", text: img.caption });
    content.push({ type: "image", data: img.data, mimeType: img.mimeType });
  }
  return { content };
}

export function toolError(e: unknown): CallToolResult {
  if (e instanceof UserError) return text(e.message, { isError: true });
  if ((e as Error)?.name === "AbortError") return text("The request was cancelled.", { isError: true });
  console.error("[bambulab-mcp-v2] tool failed:", e);
  return text(`Unexpected error: ${(e as Error)?.message ?? String(e)}`, { isError: true });
}

/** Wraps a handler so every failure becomes a model-readable `isError` result. */
export function safe<A>(fn: (args: A, ctx: ServerContext) => Promise<CallToolResult>) {
  return async (args: A, ctx: ServerContext): Promise<CallToolResult> => {
    try {
      return await fn(args, ctx);
    } catch (e) {
      return toolError(e);
    }
  };
}

/** "1.2 s" / "340 ms" */
export function duration(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;
}

/**
 * A printer by its name in the list. Names are checked when the call runs, since the list is read
 * again on every call; `known` (the names at server start) only helps the model pick one.
 */
export const printerArg = (known: string[]) =>
  z
    .string()
    .regex(PRINTER_NAME, "printer names use a-z, 0-9, _ and -")
    .describe(known.length ? `Which printer: ${known.map((n) => `"${n}"`).join(", ")}.` : "Which printer.");

/** Absolute path of a local file. */
export const localPath = (what: string) =>
  z
    .string()
    .min(1)
    .max(4096)
    .refine((p) => !p.includes("\0"), "no NUL in paths")
    .describe(`Absolute path of the ${what}.`);

/** Runs a printer call and turns connection errors into a message that says what to do. */
export async function onPrinter<T>(
  env: Pick<ToolEnv, "config">,
  name: string,
  fn: (printer: PrinterEntry) => Promise<T>,
): Promise<{ printer: PrinterEntry; value: T }> {
  const printer = getPrinter(env.config, name);
  try {
    return { printer, value: await fn(printer) };
  } catch (e) {
    if (e instanceof UserError || (e as Error)?.name === "AbortError") throw e;
    throw new UserError(explainPrinterError(name, printer, env.config.printersFile, e));
  }
}

/** A call that the user has to approve: refused unless `confirm` is true. */
export function requireConfirm(confirm: boolean | undefined, what: string) {
  if (confirm !== true) {
    throw new UserError(
      `${what} needs the user's explicit go-ahead in this conversation. Ask the user, and call again with confirm: true only after they agreed.`,
    );
  }
}
