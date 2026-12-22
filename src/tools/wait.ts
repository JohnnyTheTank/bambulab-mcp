/** wait_for_print: waits until a running print is done, stops, pauses or reports an error. */
import type { CallToolResult } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { explainPrinterError } from "../errors.js";
import { isActive, isRunning, type PrintEvent, printEvent } from "../printer/events.js";
import { isCalibration, type RawReport } from "../printer/status.js";
import { getPrinter } from "../printers.js";
import { describeState, statusText } from "./printers.js";
import { onPrinter, printerArg, progressReporter, READ, result, safe, type ToolEnv } from "./util.js";

const DEFAULT_MINUTES = 3;
const MAX_MINUTES = 60;
/** As a background task nobody waits for the call, so it can last as long as a print. */
const BACKGROUND_HOURS = 24;
/** A router that restarts, or a computer that wakes up, should not end a wait of hours. */
const BACKGROUND_GONE_MS = 10 * 60_000;
/** Right after a start or a resume, the printer still reports the old state for some seconds. */
const SETTLE_MS = 15_000;

type Outcome = PrintEvent | "not_printing" | "still_printing" | "connection_lost";

function headline(name: string, job: string, outcome: Outcome, report: RawReport, minutes: number): string {
  switch (outcome) {
    case "finished":
      return `${name}: ${job} is finished.`;
    case "failed":
      return `${name}: ${job} failed or was stopped.`;
    case "ended":
      return `${name}: ${job} has ended; the printer is idle.`;
    case "paused":
      return `${name}: ${job} is paused and waits for somebody.`;
    case "error":
      return `${name}: a new error during ${job}; the print goes on.`;
    case "percent":
      return `${name}: ${job} has reached ${report.mc_percent} %.`;
    case "layer":
      return `${name}: ${job} has reached layer ${report.layer_num}.`;
    case "not_printing":
      return `${name} is not printing, so there is nothing to wait for.`;
    case "still_printing":
      return `${name}: ${job} is still running after ${minutes} min of waiting, nothing happened. Call wait_for_print again to go on waiting.`;
    case "connection_lost":
      return `${name}: the connection broke while waiting and the printer has not answered since. Whether ${job} goes on is unknown.`;
  }
}

/** "a1: 42 %, layer 63/150" */
function progressLine(name: string, r: RawReport): string | undefined {
  const percent = Number(r.mc_percent);
  if (!(percent >= 0 && percent <= 100)) return undefined;
  const layer = r.total_layer_num ? `, layer ${r.layer_num ?? 0}/${r.total_layer_num}` : "";
  return `${name}: ${percent} %${layer}`;
}

interface WaitArgs {
  printer: string;
  until_percent?: number;
  until_layer?: number;
  snapshot?: boolean;
}

interface WaitOptions {
  /** What the printer said when the call came in. */
  first: { report: RawReport; partial: boolean };
  minutes: number;
  /** How long the printer may stay away before the wait ends. */
  goneAfterMs?: number;
  signal: AbortSignal;
  /** Called with every report while the print runs. */
  onReport: (report: RawReport) => void;
}

/** Waits for the next event of a print and returns the tool's result. */
async function waitForPrint(env: ToolEnv, args: WaitArgs, o: WaitOptions): Promise<CallToolResult> {
  const { printer: name } = args;
  const { minutes, signal, goneAfterMs } = o;
  const until = { percent: args.until_percent, layer: args.until_layer };
  const began = Date.now();
  const left = () => Math.max(1000, minutes * 60_000 - (Date.now() - began));

  let current = o.first;
  let start = current.report;
  if (!isRunning(start)) {
    await onPrinter(env, name, (p) =>
      env.printers.watch(
        p,
        (report) => {
          if (!isRunning(report)) return false;
          start = structuredClone(report);
          return true;
        },
        { timeoutMs: Math.min(SETTLE_MS, left()), signal },
      ),
    );
  }

  let outcome: Outcome;
  if (!isRunning(start)) outcome = isActive(start) ? "paused" : "not_printing";
  else {
    o.onReport(start);
    let event = printEvent(start, start, until);
    outcome = event ?? "still_printing";
    if (!event) {
      try {
        await onPrinter(env, name, (p) =>
          env.printers.watch(
            p,
            (report) => {
              o.onReport(report);
              event = printEvent(start, report, until);
              return event !== undefined;
            },
            { timeoutMs: left(), signal, goneAfterMs },
          ),
        );
        outcome = event ?? "still_printing";
      } catch (e) {
        if (signal.aborted) throw e;
        outcome = "connection_lost";
      }
    }
    // The message with the event can lack the rest, e.g. the error that belongs to a pause.
    const latest =
      outcome === "connection_lost" ? undefined : await readReport(env, name, signal).catch(() => undefined);
    if (signal.aborted) signal.throwIfAborted();
    if (latest && !latest.partial) {
      current = latest;
      outcome = printEvent(start, latest.report, until) ?? outcome;
    }
  }

  const printer = getPrinter(env.config, name);
  const waited = Math.round((Date.now() - began) / 6000) / 10;
  const job = isCalibration(start)
    ? "the calibration"
    : start.subtask_name
      ? `"${start.subtask_name}"`
      : "the print";
  const lines = [headline(name, job, outcome, current.report, waited)];
  const known = outcome !== "connection_lost";
  const state = known ? await describeState(env, printer, current.report, current.partial) : undefined;
  if (state) lines.push(statusText([state]));
  const data = {
    printer: name,
    event: outcome,
    waited_min: waited,
    ...(state && "status" in state ? { status: state.status } : {}),
  };
  if (!args.snapshot || !known) return result(lines.join("\n"), data);
  try {
    const jpeg = await env.printers.snapshot(printer, { signal });
    return result(lines.join("\n"), {}, [{ data: jpeg.toString("base64"), mimeType: "image/jpeg" }]);
  } catch (e) {
    if (signal.aborted) throw e;
    lines.push(`No camera picture: ${explainPrinterError(name, printer, env.config.printersFile, e)}`);
    return result(lines.join("\n"), data);
  }
}

const readReport = async (env: ToolEnv, name: string, signal: AbortSignal) =>
  (await onPrinter(env, name, (p) => env.printers.report(p, { signal }))).value;

export function registerWaitTool(env: ToolEnv, known: string[]) {
  env.server.registerTool(
    "wait_for_print",
    {
      title: "Wait for a print",
      description: `Bambu Lab: waits until something happens to the running print and returns what: finished, failed or stopped, paused (also when the filament runs out), or a new error; with \`until_percent\` or \`until_layer\` also when that point is reached. When nothing is printing or the print is already paused, it returns after about 15 seconds. After \`max_minutes\` without an event it returns \`event: "still_printing"\` with the current status. In clients that support MCP tasks it runs as a task in the background for up to ${BACKGROUND_HOURS} hours, until the client disconnects. In others the call itself waits, ${DEFAULT_MINUTES} minutes by default, and many of them cut off calls that take longer than a few minutes. Only reads; it changes nothing on the printer.`,
      inputSchema: z.object({
        printer: printerArg(known),
        until_percent: z.number().int().min(1).max(100).optional().describe("Also return at this progress."),
        until_layer: z.number().int().min(1).optional().describe("Also return at this layer, e.g. 2."),
        max_minutes: z
          .number()
          .min(0.5)
          .max(MAX_MINUTES)
          .optional()
          .describe(
            `Longest wait, up to ${MAX_MINUTES}. Default ${DEFAULT_MINUTES}, as a background task ${BACKGROUND_HOURS} hours.`,
          ),
        snapshot: z.boolean().optional().describe("Add a camera picture of the moment it returns."),
      }),
      annotations: READ,
    },
    safe(async (args, ctx) => {
      const { printer: name, max_minutes } = args;
      const { signal } = ctx.mcpReq;
      // Read before a task starts, so a printer that does not answer is an error of this call.
      const first = await readReport(env, name, signal);
      if (env.background.available(ctx)) {
        const minutes = max_minutes ?? BACKGROUND_HOURS * 60;
        return env.background.start(ctx, minutes * 60_000, (job) =>
          waitForPrint(env, args, {
            first,
            minutes,
            goneAfterMs: BACKGROUND_GONE_MS,
            signal: job.signal,
            onReport: (r) => {
              const line = progressLine(name, r);
              if (line) job.status(line);
            },
          }),
        );
      }
      const progress = progressReporter(ctx);
      return waitForPrint(env, args, {
        first,
        minutes: max_minutes ?? DEFAULT_MINUTES,
        signal,
        onReport: (r) => {
          const line = progressLine(name, r);
          if (line) progress(Number(r.mc_percent), 100, line);
        },
      });
    }),
  );
}
