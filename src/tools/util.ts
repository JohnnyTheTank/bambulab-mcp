/** Shared helpers for tool handlers: environment, results, errors, annotations. */
import {
  acceptedContent,
  type CallToolResult,
  type InputRequiredResult,
  inputRequired,
  inputResponse,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { Config } from "../config.js";
import { explainPrinterError, UserError } from "../errors.js";
import type { PrinterClient } from "../printer/client.js";
import type { ErrorText, RawReport } from "../printer/status.js";
import { getPrinter, PRINTER_NAME, type PrinterEntry } from "../printers.js";
import type { GuiSystem } from "../studio/gui.js";
import type { StudioLocation } from "../studio/locate.js";
import type { PresetLibrary } from "../studio/presets.js";
import type { StudioRunner } from "../studio/slicer.js";
import type { Background } from "./background.js";

export interface ToolEnv {
  server: McpServer;
  config: Config;
  /** Talks to the printers; a fake in tests. */
  printers: PrinterClient;
  /** Bambu Studio; rejects with a UserError that says how to install it. */
  studio: () => Promise<StudioLocation>;
  /** Bambu Studio's presets with the user's saved ones; the latter are read again when they changed. */
  presets: () => Promise<PresetLibrary>;
  /** The lookup for a printer's error codes; knows nothing when the report holds no errors or Bambu Studio is missing. */
  errorText: (printer: PrinterEntry, report: RawReport) => Promise<ErrorText>;
  /** Runs long waits as tasks for clients that can follow them. */
  background: Background;
  /** What the user was last asked to approve, by action; an approval holds only for that (`approval`). */
  asked: Map<string, string>;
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
export function safe<A, R extends CallToolResult | InputRequiredResult = CallToolResult>(
  fn: (args: A, ctx: ServerContext) => Promise<R>,
) {
  return async (args: A, ctx: ServerContext): Promise<R | CallToolResult> => {
    try {
      return await fn(args, ctx);
    } catch (e) {
      return toolError(e);
    }
  };
}

/**
 * Sends progress to clients that asked for it with a token; for others it does nothing. A value
 * has to be higher than the one before, so repeated and lower ones are left out.
 */
export function progressReporter(ctx: ServerContext) {
  const token = (ctx.mcpReq._meta as { progressToken?: string | number } | undefined)?.progressToken;
  let last = -1;
  return (progress: number, total: number | undefined, message: string) => {
    if (token === undefined || !(progress > last)) return;
    last = progress;
    void ctx.mcpReq
      .notify({
        method: "notifications/progress",
        params: {
          progressToken: token,
          progress,
          ...(total === undefined ? {} : { total }),
          message,
        },
      })
      .catch(() => undefined);
  };
}

/** Progress of a file transfer: at most once a second, by the bytes of a file with a known size. */
export function transferProgress(ctx: ServerContext, what: string, total: number) {
  const report = progressReporter(ctx);
  let next = 0;
  return (bytes: number) => {
    const now = Date.now();
    if (bytes <= 0 || bytes > total || (now < next && bytes < total)) return;
    next = now + 1000;
    report(bytes, total, `${what}: ${Math.floor((bytes / total) * 100)} % of ${Math.round(total / 1024)} KB`);
  };
}

/** Signs of life while something runs that does not say how far it is. */
export async function withHeartbeat<T>(
  ctx: ServerContext,
  what: string,
  work: Promise<T>,
  everyMs = 5000,
): Promise<T> {
  const report = progressReporter(ctx);
  const began = Date.now();
  const timer = setInterval(() => {
    const seconds = Math.round((Date.now() - began) / 1000);
    report(seconds, undefined, `${what}: ${seconds} s`);
  }, everyMs);
  try {
    return await work;
  } finally {
    clearInterval(timer);
  }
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

/** Does the client show dialogs (form elicitation)? Asked per request, or once per connection by older clients. */
function supportsDialog(server: McpServer, ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const current = envelope?.["io.modelcontextprotocol/clientCapabilities"] as
    | { elicitation?: unknown }
    | undefined;
  return Boolean((current ?? server.server.getClientCapabilities())?.elicitation);
}

const confirmSchema = z.object({
  confirm: z.boolean().meta({ title: "Confirm" }).describe("Tick to go ahead."),
});

/**
 * An action the user has to approve. Returns undefined when it is approved, else the result to
 * return: a dialog to show, or an error that says what is missing.
 *
 * `confirm: true` (the user agreed in the conversation) is the approval, unless
 * BAMBU_REQUIRE_DIALOG is set. Without it, clients with dialogs get one. The flag comes first
 * because some clients announce dialogs, cannot show them and decline on their own.
 *
 * The user approves what they were shown. When that changed since (another job is running, the
 * spools were swapped), the approval does not count and the user is asked again.
 */
export function approval(
  env: Pick<ToolEnv, "server" | "config" | "asked">,
  ctx: ServerContext,
  confirm: boolean | undefined,
  /** "Stopping the print on a1" */
  what: string,
  details: string[] = [],
  /** What must still be the same when the approval arrives. Default: the details. */
  subject = details.join("\n"),
): CallToolResult | InputRequiredResult | undefined {
  const strict = env.config.requireDialog;
  const facts = details.length ? `\n${details.join("\n")}` : "";
  const before = env.asked.get(what);
  const approved = () => {
    env.asked.delete(what);
    if (before === undefined || before === subject) return undefined;
    // Without a dialog the next confirm: true is about the facts in this answer.
    if (!strict) env.asked.set(what, subject);
    return text(
      `${what}: not done. Something changed since the user was asked. Tell the user how it is now, ask again and then repeat the call.${facts}`,
      { isError: true },
    );
  };
  if (confirm === true && !strict) return approved();
  if (supportsDialog(env.server, ctx)) {
    const answer = inputResponse(ctx.mcpReq.inputResponses, "confirm");
    const given = acceptedContent(ctx.mcpReq.inputResponses, "confirm", confirmSchema);
    if (given?.confirm === true) return approved();
    if (given || (answer.kind === "elicit" && answer.action !== "accept")) {
      return text(
        `${what}: not done, the confirmation dialog was declined.${strict ? "" : " Some clients decline it on their own when they cannot show it. If the user agreed to exactly this in the conversation, call again with confirm: true."}`,
        { isError: true },
      );
    }
    env.asked.set(what, subject);
    return inputRequired({
      inputRequests: {
        confirm: inputRequired.elicit({ message: `${what}?${facts}`, requestedSchema: confirmSchema }),
      },
    });
  }
  if (strict) {
    return text(
      `${what} needs a confirmation dialog (BAMBU_REQUIRE_DIALOG is set), which this client does not support. The user can do it on the printer or in Bambu Studio.`,
      { isError: true },
    );
  }
  env.asked.set(what, subject);
  return text(
    `${what} needs the user's explicit go-ahead in this conversation. Ask the user, and call again with confirm: true only after they agreed.${facts}`,
    { isError: true },
  );
}
