/** What wait_for_print waits for: the moment something about a print changes that a person cares about. */
import { ACTIVE_STATES, type RawReport } from "./status.js";

export type PrintEvent = "finished" | "failed" | "ended" | "paused" | "error" | "percent" | "layer";

export interface Until {
  percent?: number;
  layer?: number;
}

export const isActive = (report: RawReport) => ACTIVE_STATES.has(String(report.gcode_state));

/** A print is under way and does not wait for somebody. */
export const isRunning = (report: RawReport) => isActive(report) && report.gcode_state !== "PAUSE";

/**
 * HMS codes about the software talking to the printer, not about the print: 0500-0500-0001-0007
 * (command verification failed) and 0500-0500-0001-0031 (Studio not compatible). An A1 raised the
 * second one again and again during a print that went well. The status still shows them.
 */
const isSoftwareNotice = (h: { attr?: unknown; code?: unknown }) =>
  Number(h.attr) === 0x05000500 && [0x00010007, 0x00010031].includes(Number(h.code));

function errorCodes(report: RawReport): string[] {
  const codes = (report.hms ?? []).filter((h) => !isSoftwareNotice(h)).map((h) => `${h.attr}-${h.code}`);
  if (Number(report.print_error) > 0) codes.push(`print-${report.print_error}`);
  return codes;
}

/**
 * The event in `now`, seen from the report at the start of the wait; undefined while the print just
 * goes on. Errors that were there at the start do not count again.
 */
export function printEvent(start: RawReport, now: RawReport, until: Until = {}): PrintEvent | undefined {
  if (now.gcode_state === "FINISH") return "finished";
  if (now.gcode_state === "FAILED") return "failed";
  if (now.gcode_state === "IDLE") return "ended";
  if (now.gcode_state === "PAUSE") return "paused";
  const known = new Set(errorCodes(start));
  if (errorCodes(now).some((code) => !known.has(code))) return "error";
  // While the printer prepares, both numbers can still be those of the last print.
  if (now.gcode_state !== "RUNNING") return undefined;
  if (until.percent !== undefined && Number(now.mc_percent) >= until.percent) return "percent";
  if (until.layer !== undefined && Number(now.layer_num) >= until.layer) return "layer";
  return undefined;
}
