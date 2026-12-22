/**
 * Does a sliced file fit the printer it is about to be printed on? Compared are the printer model
 * and nozzle it was sliced for with the printer list and the live report, and its filaments with
 * the loaded spools. Pure functions: start_print and upload_file use them.
 */
import { studioModel } from "../printers.js";
import type { Inspection, PlateInfo } from "../studio/inspect.js";
import { externalMaterial, type LoadedSpool, loadedSpools, type RawReport, slotName } from "./status.js";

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

/**
 * What speaks against printing the file on this kind of printer: `problems` do not fit, `unknown`
 * could not be compared. Both keep a print from starting.
 */
export function machineProblems(
  file: Pick<Inspection, "printer_model" | "printer" | "nozzle_mm">,
  printer: { name: string; model?: string },
  nozzle?: number,
): { problems: string[]; unknown: string[] } {
  const problems: string[] = [];
  const unknown: string[] = [];
  const slicedFor = file.printer_model ?? file.printer?.replace(/ \d\.\d nozzle$/, "");
  if (!slicedFor) unknown.push("the file does not say which printer it was sliced for");
  else if (!printer.model) unknown.push(`${printer.name} has no "model" in the printer list; add it there`);
  else if (!sameGcode(studioModel(slicedFor), studioModel(printer.model)))
    problems.push(
      `it was sliced for a ${studioModel(slicedFor)}, but ${printer.name} is a ${studioModel(printer.model)}`,
    );
  if (nozzle === undefined) unknown.push(`${printer.name} did not report its nozzle`);
  else {
    if (!file.nozzle_mm) unknown.push("the file does not say which nozzle it was sliced for");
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
const spoolName = (s: LoadedSpool) =>
  `${slotName(s.id)} (${[s.type, s.transparent ? "transparent" : s.color].filter(Boolean).join(" ")})`;

export interface SlotPlan {
  /** Slot per filament of the file, -1 for the ones this plate does not use. */
  mapping: number[];
  /** "PETG #1010F0 from AMS 1 slot 3 (PETG #0000FF)" per used filament. */
  uses: string[];
  /** Nothing to print from: no slot, an empty one. No flag gets past these. */
  blocked: string[];
  /** Another material than the file's; the user can accept it. */
  mismatched: string[];
  notes: string[];
}

/** The percentage a printer measures stands for up to 10 g on a full 1 kg spool. */
const SPOOL_TOLERANCE_G = 10;

/**
 * Spools that hold less than the plate needs, or about as much. Only spools with a Bambu tag are
 * measured, so nothing is said about others. A hint, not a check: the numbers are not exact.
 */
export function spoolNotes(filaments: FileFilament[], mapping: number[], report: RawReport): string[] {
  const spools = [...loadedSpools(report), externalMaterial(report)].filter((s) => s !== undefined);
  const needs = new Map<number, number>();
  for (const f of filaments) {
    const slot = mapping[f.id - 1] ?? -1;
    if (slot >= 0 && f.used_g) needs.set(slot, (needs.get(slot) ?? 0) + f.used_g);
  }
  return [...needs].flatMap(([slot, grams]) => {
    const spool = spools.find((s) => s.id === slot);
    const left = spool?.remaining_g;
    if (!spool || left === undefined || grams < left - SPOOL_TOLERANCE_G) return [];
    const spare = spools.find(
      (s) => s.id !== slot && s.id < 254 && s.filamentId === spool.filamentId && s.color === spool.color,
    );
    const refill = spare ? ` With AMS auto refill the printer goes on from ${slotName(spare.id)}.` : "";
    const need = Math.round(grams * 10) / 10;
    return [
      `${spoolName(spool)} holds about ${left} g and the print needs ${need} g: it ${grams > left ? "will probably" : "may"} run out.${refill}`,
    ];
  });
}

/**
 * Finds the slot for every filament the plate uses, or checks the given `mapping`. Only slots with
 * the right material count; the closest pair of colours is matched first, then the next closest.
 */
export function planSlots(
  filaments: FileFilament[],
  report: RawReport,
  opts: { useAms: boolean; mapping?: number[]; total?: number },
): SlotPlan {
  const external = externalMaterial(report);
  const ams = loadedSpools(report).filter((s) => s.id < 254);
  const plan: SlotPlan = { mapping: [], uses: [], blocked: [], mismatched: [], notes: [] };
  const length = Math.max(opts.total ?? 0, ...filaments.map((f) => f.id), 1);
  plan.mapping = Array.from({ length }, () => -1);

  const chosen = new Map<number, number>();
  if (opts.mapping) {
    for (const f of filaments) {
      const slot = opts.mapping[f.id - 1];
      if (slot !== undefined && slot >= 0) chosen.set(f.id, slot);
    }
  } else if (!opts.useAms) {
    for (const f of filaments) chosen.set(f.id, 254);
  } else {
    const pairs = filaments
      .flatMap((f) =>
        ams
          .filter((s) => (f.type ? fits(s, f) : s.active))
          .map((s) => ({
            f,
            s,
            distance: colorDistance(s.color, f.color),
            same: Boolean(f.tray_info_idx) && s.filamentId === f.tray_info_idx,
          })),
      )
      .sort(
        (a, b) =>
          a.distance - b.distance ||
          Number(b.same) - Number(a.same) ||
          // A clear spool is compared as white; a white one comes first.
          Number(a.s.transparent ?? false) - Number(b.s.transparent ?? false) ||
          Number(b.s.active) - Number(a.s.active) ||
          a.f.id - b.f.id ||
          a.s.id - b.s.id,
      );
    const taken = new Set<number>();
    for (const { f, s } of pairs) {
      if (chosen.has(f.id) || taken.has(s.id)) continue;
      chosen.set(f.id, s.id);
      taken.add(s.id);
    }
    // More filaments than slots with that material: the closest one feeds several.
    for (const { f, s } of pairs) if (!chosen.has(f.id)) chosen.set(f.id, s.id);
  }

  if (filaments.filter((f) => (chosen.get(f.id) ?? -1) >= 254).length > 1)
    plan.blocked.push("it uses several filaments from the external spool, which holds only one");

  const used = new Set<number>();
  for (const f of filaments) {
    const slot = chosen.get(f.id);
    if (slot === undefined) {
      plan.blocked.push(
        opts.mapping
          ? `ams_mapping names no slot for ${filamentName(f)}`
          : `no AMS slot holds the material of ${filamentName(f)}; loaded: ${ams.map(spoolName).join(", ") || "nothing"}`,
      );
      continue;
    }
    plan.mapping[f.id - 1] = slot;
    const spool = slot >= 254 ? external : ams.find((s) => s.id === slot);
    if (!spool) {
      if (slot >= 254) plan.notes.push("The printer does not know what is on the external spool.");
      else
        plan.blocked.push(
          `${slotName(slot)}, needed for ${filamentName(f)}, is empty or its material is not set on the printer`,
        );
    } else if (f.type && !fits(spool, f)) {
      plan.mismatched.push(`${filamentName(f)} would print from ${spoolName(spool)}`);
    } else if (used.has(slot)) {
      plan.notes.push(`${slotName(slot)} feeds more than one filament of the file.`);
    }
    used.add(slot);
    plan.uses.push(
      `${[f.type, f.color].filter(Boolean).join(" ") || `filament ${f.id}`} from ${spool ? spoolName(spool) : slotName(slot)}`,
    );
  }
  return plan;
}
