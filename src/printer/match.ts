/**
 * Does a sliced file fit the printer it is about to be printed on? Compared are the printer model
 * and nozzle it was sliced for with the printer list and the live report, and its filaments with
 * the loaded spools. Pure functions: start_print and upload_file use them.
 */
import { studioModel } from "../printers.js";
import type { Inspection, PlateInfo } from "../studio/inspect.js";
import { type LoadedSpool, loadedSpools, type RawReport, slotName } from "./status.js";

/** Printers that run each other's G-code, as Bambu Studio has them (resources/printers, compatible_machine). */
const SAME_GCODE = [
  ["X1 Carbon", "X1", "P1P", "P1S", "X1E"],
  ["H2D", "H2D Pro"],
];

/**
 * Printers with several nozzles. Starting a print there needs a nozzle for every filament, which
 * this server does not send; Bambu Studio's window does.
 */
export const MULTI_NOZZLE_MODELS = new Set(["H2D", "H2D Pro", "H2C", "X2D", "H3C", "P3C"]);

export function sameGcode(a: string, b: string): boolean {
  return a === b || SAME_GCODE.some((group) => group.includes(a) && group.includes(b));
}

/** What speaks against printing the file on this kind of printer; empty when it fits. */
export function machineProblems(
  file: Pick<Inspection, "printer_model" | "printer" | "nozzle_mm">,
  printer: { name: string; model?: string },
  nozzle?: number,
): { problems: string[]; unknown: string[] } {
  const problems: string[] = [];
  const unknown: string[] = [];
  const slicedFor = file.printer_model ?? file.printer?.replace(/ \d\.\d nozzle$/, "");
  if (!slicedFor) unknown.push("The file does not say which printer it was sliced for.");
  else if (!printer.model)
    unknown.push(`${printer.name} has no "model" in the printer list, so the printer was not compared.`);
  else if (!sameGcode(studioModel(slicedFor), studioModel(printer.model)))
    problems.push(
      `it was sliced for a ${studioModel(slicedFor)}, but ${printer.name} is a ${studioModel(printer.model)}`,
    );
  if (nozzle === undefined)
    unknown.push(`${printer.name} did not report its nozzle, so the nozzle was not compared.`);
  else {
    if (!file.nozzle_mm) unknown.push("The file does not say which nozzle it was sliced for.");
    else if (Math.abs(file.nozzle_mm - nozzle) > 0.001)
      problems.push(
        `it was sliced for a ${file.nozzle_mm} mm nozzle, but ${printer.name} has a ${nozzle} mm nozzle`,
      );
  }
  return { problems, unknown };
}

const sameType = (a: string | undefined, b: string | undefined) =>
  Boolean(a && b) && a!.trim().toUpperCase() === b!.trim().toUpperCase();

const rgb = (hex: string | undefined) =>
  /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i
    .exec(hex ?? "")
    ?.slice(1)
    .map((h) => Number.parseInt(h, 16));

function colorDistance(a: string | undefined, b: string | undefined): number {
  const [x, y] = [rgb(a), rgb(b)];
  if (!x || !y) return 1000;
  return Math.hypot(x[0]! - y[0]!, x[1]! - y[1]!, x[2]! - y[2]!);
}

type FileFilament = PlateInfo["filaments"][number];

/** The same Bambu filament or the same material. Support materials are "PLA-S" on some printers. */
const fits = (s: LoadedSpool, f: FileFilament) =>
  Boolean(f.tray_info_idx && s.filamentId === f.tray_info_idx) || sameType(s.type, f.type);

const filamentName = (f: FileFilament) =>
  `filament ${f.id} (${[f.type ?? "unknown material", f.color].filter(Boolean).join(" ")})`;
const spoolName = (s: LoadedSpool) => `${slotName(s.id)} (${[s.type, s.color].filter(Boolean).join(" ")})`;

export interface SlotPlan {
  /** Slot per filament of the file, -1 for the ones this plate does not use. */
  mapping: number[];
  /** "PETG #000000 from AMS 1 slot 2" per used filament. */
  uses: string[];
  /** Material that does not match, or no slot to print from. */
  problems: string[];
  notes: string[];
}

/**
 * Finds the slot for every filament the plate uses, or checks the given `mapping`. Among the slots
 * with the right material the same Bambu filament wins, then the closest colour, then the active one.
 */
export function planSlots(
  filaments: FileFilament[],
  report: RawReport,
  opts: { useAms: boolean; mapping?: number[]; total?: number },
): SlotPlan {
  const loaded = loadedSpools(report);
  const spools = loaded.filter((s) => (opts.useAms ? s.id !== 254 : s.id === 254));
  const plan: SlotPlan = { mapping: [], uses: [], problems: [], notes: [] };
  const length = Math.max(opts.total ?? 0, ...filaments.map((f) => f.id), 1);
  plan.mapping = Array.from({ length }, () => -1);
  const taken = new Set<number>();

  if (!opts.useAms && filaments.length > 1)
    plan.problems.push(`it uses ${filaments.length} filaments, but the external spool holds only one`);

  for (const f of filaments) {
    let slot: number | undefined;
    if (opts.mapping) {
      slot = opts.mapping[f.id - 1];
      if (slot === undefined || slot < 0) {
        plan.problems.push(`ams_mapping names no slot for ${filamentName(f)}`);
        continue;
      }
    } else if (!opts.useAms) {
      slot = 254;
    } else {
      const fitting = spools
        .filter((s) => (f.type ? fits(s, f) : s.active))
        .sort(
          (a, b) =>
            Number(taken.has(a.id)) - Number(taken.has(b.id)) ||
            Number(b.filamentId === f.tray_info_idx) - Number(a.filamentId === f.tray_info_idx) ||
            colorDistance(a.color, f.color) - colorDistance(b.color, f.color) ||
            Number(b.active) - Number(a.active) ||
            a.id - b.id,
        );
      slot = fitting[0]?.id;
      if (slot === undefined) {
        plan.problems.push(
          `no AMS slot holds the material of ${filamentName(f)}; loaded: ${spools.map(spoolName).join(", ") || "nothing"}`,
        );
        continue;
      }
    }
    plan.mapping[f.id - 1] = slot;
    const spool = loaded.find((s) => s.id === slot);
    if (!spool) {
      if (slot >= 254) plan.notes.push("The printer does not know what is on the external spool.");
      else plan.problems.push(`${slotName(slot)} is empty or unknown, needed for ${filamentName(f)}`);
    } else if (f.type && !fits(spool, f)) {
      plan.problems.push(`${filamentName(f)} would print from ${spoolName(spool)}`);
    } else if (taken.has(slot)) {
      plan.notes.push(`${slotName(slot)} feeds more than one filament of the file.`);
    }
    taken.add(slot);
    plan.uses.push(
      `${[f.type, f.color].filter(Boolean).join(" ") || `filament ${f.id}`} from ${slotName(slot)}`,
    );
  }
  return plan;
}
