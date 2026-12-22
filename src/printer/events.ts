/** What wait_for_print waits for: the moment something about a print changes that a person cares about. */
import { ACTIVE_STATES, isSoftwareNotice, type RawReport } from "./status.js";

export type PrintEvent = "finished" | "failed" | "ended" | "paused" | "error" | "percent" | "layer";

export interface Until {
  percent?: number;
  layer?: number;
}

export const isActive = (report: RawReport) => ACTIVE_STATES.has(String(report.gcode_state));

/** A print is under way and does not wait for somebody. */
export const isRunning = (report: RawReport) => isActive(report) && report.gcode_state !== "PAUSE";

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
