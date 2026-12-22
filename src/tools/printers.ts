/** Read tools for the printers: status, camera, SD card files, and the chamber light. */
import { setTimeout as sleep } from "node:timers/promises";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import * as z from "zod/v4";
import { explainPrinterError, UserError } from "../errors.js";
import { checkRemotePath, DEFAULT_FOLDERS, type Listing } from "../printer/ftps.js";
import {
  chamberLight,
  type RawReport,
  type StatusSummary,
  statusLine,
  summarizeReport,
} from "../printer/status.js";
import {
  cameraProtocol,
  describePrinters,
  loadPrinters,
  type PrinterEntry,
  publicPrinter,
} from "../printers.js";
import {
  DASHBOARD_META,
  onPrinter,
  printerArg,
  READ,
  result,
  safe,
  type ToolEnv,
  WRITE_IDEMPOTENT,
} from "./util.js";

interface PrinterHead {
  name: string;
  model?: string;
  note?: string;
  camera: string;
  /** The address in use when the printer was not at the one in the printer list. */
  moved_to?: string;
}

export type PrinterState = PrinterHead & ({ status: StatusSummary } | { error: string } | { raw: RawReport });

const head = (p: PrinterEntry): PrinterHead => ({
  name: p.name,
  ...(p.model ? { model: p.model } : {}),
  ...(p.note ? { note: p.note } : {}),
  camera: cameraProtocol(p),
});

/** A report as printer_status shows it. */
export async function describeState(
  env: Pick<ToolEnv, "printers" | "errorText">,
  p: PrinterEntry,
  report: RawReport,
  partial: boolean,
): Promise<PrinterState> {
  const explain = await env.errorText(p, report);
  const moved = env.printers.movedTo(p);
  return {
    ...head(p),
    ...(moved ? { moved_to: moved } : {}),
    status: summarizeReport(report, partial, new Date(), explain),
  };
}

/** Status of the named printers (all when none is named), side by side; a printer that fails has `error`. */
export async function collectStatus(
  env: Pick<ToolEnv, "config" | "printers" | "errorText">,
  printer: string | undefined,
  opts: { full?: boolean; signal?: AbortSignal } = {},
): Promise<PrinterState[]> {
  const printers = loadPrinters(env.config);
  if (printer && !printers[printer]) {
    throw new UserError(`Unknown printer "${printer}". Configured: ${Object.keys(printers).join(", ")}.`);
  }
  const wanted = printer ? [printers[printer]!] : Object.values(printers);
  return Promise.all(
    wanted.map(async (p): Promise<PrinterState> => {
      try {
        const { report, partial } = await env.printers.report(p, { signal: opts.signal });
        if (opts.full) return { ...head(p), raw: report };
        return await describeState(env, p, report, partial);
      } catch (e) {
        if ((e as Error)?.name === "AbortError") throw e;
        return { ...head(p), error: explainPrinterError(p.name, p, env.config.printersFile, e) };
      }
    }),
  );
}

export function statusText(states: PrinterState[]): string {
  return states
    .map((s) => {
      if ("error" in s) return s.error;
      if ("raw" in s)
        return `${s.name}: raw report with ${Object.keys(s.raw).length} fields (see structuredContent).`;
      const line = statusLine(s.name, s.status);
      const filaments = s.status.filaments
        ?.map(
          (f) =>
            `${f.active ? "▶ " : ""}${f.slot} ${[f.type, f.name, f.color].filter(Boolean).join(" ")}${f.remaining_percent !== undefined ? ` ${f.remaining_percent} %${f.remaining_g !== undefined ? ` (~${f.remaining_g} g)` : ""}` : ""}`,
        )
        .join("; ");
      const units = s.status.ams
        ?.map((u) =>
          [
            u.unit,
            u.humidity_percent !== undefined
              ? `${u.humidity_percent} % humidity`
              : u.humidity_level !== undefined && `dryness ${u.humidity_level} of 5 (5 is dry)`,
            u.temp_c !== undefined && `${u.temp_c} °C`,
          ]
            .filter(Boolean)
            .join(", "),
        )
        .join("; ");
      const moved =
        s.moved_to &&
        `  address: found at ${s.moved_to}, not at the one in the printer list; enter it there as "host" (or reserve it in the router)`;
      return [line, moved, filaments && `  filament: ${filaments}`, units && `  AMS: ${units}`]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n");
}

/** The camera adapts its exposure for a moment after the light comes on. */
const LIGHT_SETTLE_MS = 1500;

/** A picture with the chamber light on. Afterwards the light is as it was, also when something failed. */
async function pictureWithLight(env: ToolEnv, name: string, signal: AbortSignal) {
  const { value } = await onPrinter(env, name, (p) => env.printers.report(p, { signal }));
  const before = chamberLight(value.report);
  const putBack = async (): Promise<string> => {
    if (before === "on") return "The light was on already.";
    if (before !== "off") return "The light is on now; the printer did not say how it was before.";
    // Without the signal: the light goes off again also when the call was cancelled.
    const off = await onPrinter(env, name, (p) => env.printers.setLight(p, false)).catch(() => undefined);
    return off?.value.confirmed
      ? "The light is off again."
      : `The light may still be on: ${name} did not confirm that it is off. Check with printer_status.`;
  };
  try {
    if (before !== "on") {
      await onPrinter(env, name, (p) => env.printers.setLight(p, true, { signal }));
      await sleep(LIGHT_SETTLE_MS, undefined, { signal });
    }
    const { value: jpeg } = await onPrinter(env, name, (p) => env.printers.snapshot(p, { signal }));
    return { jpeg, light: await putBack() };
  } catch (e) {
    const light = await putBack();
    if (signal.aborted || !(e instanceof UserError)) throw e;
    throw new UserError(`${e.message} ${light}`);
  }
}

/** The text and the image of a camera result. */
function pictureResult(printer: string, jpeg: Buffer, note = "") {
  const when = new Date().toLocaleString("sv-SE");
  return result(`Camera of ${printer}, taken ${when}.${note && ` ${note}`}`, {}, [
    { data: jpeg.toString("base64"), mimeType: "image/jpeg" },
  ]);
}

export function registerPrinterTools(env: ToolEnv, known: string[]) {
  const { server, config } = env;
  let fleet = "none configured yet (run check_setup)";
  try {
    fleet = describePrinters(loadPrinters(config));
  } catch {
    // Reported by check_setup and by every call.
  }

  registerAppTool(
    server,
    "printer_status",
    {
      title: "Printer status",
      description: `Bambu Lab: live status of one printer or, without "printer", of all of them: state, job, stage, progress, layer, remaining time and finish time, nozzle/bed/chamber temperatures, nozzle, fans, loaded filaments (AMS slots with colour and remaining amount), humidity and temperature of an AMS with sensors, and errors (HMS codes with their meaning when Bambu Studio is installed). In clients with MCP Apps the result opens the printer dashboard. Printers: ${fleet}.`,
      inputSchema: z.object({
        printer: printerArg(known).optional().describe("Which printer. Leave out for all printers."),
        full: z
          .boolean()
          .optional()
          .describe("Return the printer's whole raw report instead of the summary. Large; for debugging."),
      }),
      annotations: READ,
      _meta: DASHBOARD_META,
    },
    safe(async ({ printer, full }, ctx) => {
      const states = await collectStatus(env, printer, { full, signal: ctx.mcpReq.signal });
      const failed = states.filter((s) => "error" in s);
      const r = result(statusText(states), { printers: states });
      return failed.length === states.length ? { ...r, isError: true } : r;
    }),
  );

  server.registerTool(
    "camera_snapshot",
    {
      title: "Camera snapshot",
      description: `Bambu Lab: one current picture from a printer's built-in camera, as a JPEG. A1 and P1 series over their camera port; X1, H2 and P2 series over RTSP, which needs ffmpeg. It says when the chamber light is off; for a dark room set_light takes a picture with the light on (\`picture: true\`). Printers: ${fleet}.`,
      inputSchema: z.object({ printer: printerArg(known) }),
      annotations: READ,
    },
    safe(async ({ printer }, ctx) => {
      const { signal } = ctx.mcpReq;
      const [{ value: jpeg }, light] = await Promise.all([
        onPrinter(env, printer, (p) => env.printers.snapshot(p, { signal })),
        // Only for the hint, so the picture does not depend on it.
        onPrinter(env, printer, (p) => env.printers.report(p, { signal, timeoutMs: 3000 })).then(
          ({ value }) => chamberLight(value.report),
          () => undefined,
        ),
      ]);
      return pictureResult(
        printer,
        jpeg,
        light === "off"
          ? "The chamber light is off; set_light with picture: true takes one with the light on."
          : "",
      );
    }),
  );

  server.registerTool(
    "list_files",
    {
      title: "List files on the printer",
      description: `Bambu Lab: files on a printer's SD card, newest first, with size and date. Without "folder" it lists the top level and the folders ${DEFAULT_FOLDERS.map((f) => `/${f}`).join(", ")}. Nothing is read, written or deleted. Printers: ${fleet}.`,
      inputSchema: z.object({
        printer: printerArg(known),
        folder: z.string().max(512).optional().describe('One folder to list instead, e.g. "/timelapse".'),
      }),
      annotations: READ,
    },
    safe(async ({ printer, folder }, ctx) => {
      const dir = folder ? checkRemotePath(folder, "folder") : undefined;
      const { value: listing } = await onPrinter(env, printer, (p) =>
        env.printers.listFiles(p, dir, { signal: ctx.mcpReq.signal }),
      );
      return result(listingText(printer, listing), { printer, folders: listing });
    }),
  );

  server.registerTool(
    "set_light",
    {
      title: "Switch the chamber light",
      description: `Bambu Lab: switches a printer's chamber light on or off. With \`picture: true\` it takes a camera picture with the light on and then puts the light back as it was. Printers: ${fleet}.`,
      inputSchema: z.object({
        printer: printerArg(known),
        on: z.boolean().describe("true switches the light on, false off."),
        picture: z
          .boolean()
          .optional()
          .describe("With on: true: only for one camera picture, which is returned. Default false."),
      }),
      annotations: WRITE_IDEMPOTENT,
    },
    safe(async ({ printer, on, picture }, ctx) => {
      if (picture) {
        if (!on)
          throw new UserError("`picture` needs on: true; the light goes back to how it was afterwards.");
        const { jpeg, light } = await pictureWithLight(env, printer, ctx.mcpReq.signal);
        return pictureResult(printer, jpeg, light);
      }
      const { value } = await onPrinter(env, printer, (p) =>
        env.printers.setLight(p, on, { signal: ctx.mcpReq.signal }),
      );
      const state = on ? "on" : "off";
      const message = value.confirmed
        ? `The light of ${printer} is ${state}.`
        : `Asked ${printer} to switch the light ${state}, but the printer did not confirm it. Check with printer_status or a camera picture.`;
      return result(message, { printer, light: state, confirmed: value.confirmed });
    }),
  );
}

export function listingText(printer: string, listing: Listing): string {
  const lines = [`SD card of ${printer}:`];
  for (const [folder, entries] of Object.entries(listing)) {
    const files = entries.filter((e) => "name" in e).length;
    const folders = entries.filter((e) => "folder" in e).length;
    lines.push(
      `${folder}: ${files} file${files === 1 ? "" : "s"}${folders ? `, ${folders} folder${folders === 1 ? "" : "s"}` : ""}`,
    );
    for (const e of entries.slice(0, 15)) {
      if ("folder" in e) lines.push(`  ${e.folder}/`);
      else if ("name" in e) lines.push(`  ${e.name} (${e.size_kb} KB${e.modified ? `, ${e.modified}` : ""})`);
      else lines.push(`  ${e.note}`);
    }
    if (entries.length > 15) lines.push(`  … ${entries.length - 15} more in structuredContent`);
  }
  return lines.join("\n");
}

export { publicPrinter };
