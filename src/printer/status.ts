/**
 * Turns a printer's raw MQTT report into the summary the model reads, and into the facts slicing
 * needs. Pure functions: tested with recorded reports, no printer involved.
 */

/** A printer's `print` report, merged from full and partial pushes. Field names are Bambu's. */
export type RawReport = Record<string, unknown> & {
  gcode_state?: string;
  subtask_name?: string;
  stg_cur?: number;
  /** The stages of the running job, in order. */
  stg?: number[];
  mc_percent?: number | string;
  layer_num?: number;
  total_layer_num?: number;
  mc_remaining_time?: number | string;
  spd_lvl?: number;
  nozzle_temper?: number | string;
  nozzle_target_temper?: number | string;
  bed_temper?: number | string;
  bed_target_temper?: number | string;
  chamber_temper?: number | string;
  nozzle_diameter?: string | number;
  nozzle_type?: string;
  cooling_fan_speed?: string | number;
  big_fan1_speed?: string | number;
  big_fan2_speed?: string | number;
  print_error?: number;
  hms?: { attr: number; code: number }[];
  lights_report?: { node: string; mode: string }[];
  wifi_signal?: string;
  ams?: { ams?: AmsUnit[]; tray_now?: string | number };
  vt_tray?: Tray;
  /** Newer printers (H2 series): one entry per hotend. Field names from the community's notes. */
  device?: {
    extruder?: { info?: { id?: number; temp?: number }[]; state?: number };
    nozzle?: { info?: { id?: number; diameter?: number | string; type?: string }[] };
  };
  gcode_file?: string;
};

export interface Tray {
  id?: string | number;
  tray_type?: string;
  tray_sub_brands?: string;
  tray_color?: string;
  tray_info_idx?: string;
  tag_uid?: string;
  remain?: number | string;
  /** Grams of filament on a full spool; "0" when unknown. */
  tray_weight?: string | number;
}
export interface AmsUnit {
  id: string | number;
  /** 1 (wet) to 5 (dry). */
  humidity?: string;
  /** Relative humidity in percent; AMS 2 Pro, AMS HT and newer firmware. */
  humidity_raw?: string;
  temp?: string;
  tray?: Tray[];
}

export const ACTIVE_STATES = new Set(["PREPARE", "SLICING", "RUNNING", "PAUSE"]);
export const SPEED_LEVELS: Record<number, string> = {
  1: "silent",
  2: "standard",
  3: "sport",
  4: "ludicrous",
};
export const SPEED_BY_NAME = { silent: 1, standard: 2, sport: 3, ludicrous: 4 } as const;

/** As Bambu Studio names them (get_stage_string in DeviceManager.cpp); a stop starts with "paused". */
export const STAGES: Record<number, string> = {
  0: "printing",
  1: "auto bed leveling",
  2: "preheating bed",
  3: "vibration compensation",
  4: "changing filament",
  5: "M400 pause",
  6: "paused: filament runout",
  7: "heating nozzle",
  8: "calibrating dynamic flow",
  9: "scanning bed surface",
  10: "inspecting first layer",
  11: "identifying build plate",
  12: "calibrating micro lidar",
  13: "homing toolhead",
  14: "cleaning nozzle tip",
  15: "checking extruder temperature",
  16: "paused by user",
  17: "paused: front cover fell off",
  18: "calibrating micro lidar",
  19: "calibrating flow ratio",
  20: "paused: nozzle temperature malfunction",
  21: "paused: bed temperature malfunction",
  22: "unloading filament",
  23: "paused: skipped step",
  24: "loading filament",
  25: "motor noise cancellation",
  26: "paused: AMS lost",
  27: "paused: heat break fan too slow",
  28: "paused: chamber temperature control error",
  29: "cooling chamber",
  30: "paused by G-code",
  31: "motor noise showoff",
  32: "paused: filament covers the nozzle",
  33: "paused: cutter error",
  34: "paused: first layer error",
  35: "paused: nozzle clog",
  36: "measuring motion precision",
  37: "enhancing motion precision",
  38: "measuring motion accuracy",
  39: "calibrating nozzle offset",
  40: "high temperature auto bed leveling",
  41: "checking the quick release lever",
  42: "checking door and upper cover",
  43: "calibrating laser",
  44: "checking the platform",
  45: "confirming BirdsEye camera location",
  46: "calibrating BirdsEye camera",
  47: "auto bed leveling, phase 1",
  48: "auto bed leveling, phase 2",
  49: "heating chamber",
  50: "adjusting bed temperature",
  51: "printing calibration lines",
  52: "checking the material",
  53: "calibrating live view camera",
  54: "waiting for the bed to reach its temperature",
  55: "checking the material position",
  56: "calibrating cutting module offset",
  57: "measuring surface",
  58: "thermal preconditioning for the first layer",
  59: "homing blade holder",
  60: "calibrating camera offset",
  61: "calibrating blade holder position",
  62: "testing hotend pick and place",
  63: "waiting for the chamber temperature to equalize",
  64: "preparing hotend",
  65: "calibrating nozzle clumping detection",
  66: "purifying chamber air",
  67: "measuring rotary attachment",
  68: "moving the toolhead above the purge chute",
  69: "cooling down the nozzle",
  70: "moving the toolhead to the center of the bed",
  71: "fitting arcs",
  72: "detecting the hotend type",
  73: "checking build plate alignment",
  74: "looking for foreign objects on the bed",
  75: "looking for foreign objects under the bed",
  76: "extruding before the print",
  77: "preparing AMS",
};

/**
 * The printer's own calibration, started on its screen or in Bambu Studio. It reports like a print
 * under this file name; its remaining time is that of the whole calibration and does not count down
 * (seen on an A1 and an A1 mini).
 */
export const isCalibration = (r: RawReport) =>
  [r.gcode_file, r.subtask_name].some((name) => typeof name === "string" && /auto_cali_for_user/i.test(name));

/**
 * HMS codes about the software talking to the printer, not about the print: 0500-0500-0001-0007
 * (command verification failed) and 0500-0500-0001-0031 (Studio not compatible). An A1 raised the
 * second one again and again during a print that went well.
 */
export const isSoftwareNotice = (h: { attr?: unknown; code?: unknown }) =>
  Number(h.attr) === 0x05000500 && [0x00010007, 0x00010031].includes(Number(h.code));

const hex4 = (n: number) => (n & 0xffff).toString(16).toUpperCase().padStart(4, "0");
export const code8 = (n: number) => `${hex4(n >>> 16)}-${hex4(n)}`;
const temp = (now: unknown, target: unknown) => ({
  now: Math.round(Number(now) * 10) / 10,
  target: Number(target ?? 0),
});
/** Fan speeds come as 0–15 (the printer's steps); shown in percent. */
const fanPercent = (raw: unknown) => Math.round((Number(raw) / 15) * 100);

export interface FilamentEntry {
  slot: string;
  type: string;
  name?: string;
  /** "#RRGGBB" or "transparent" */
  color?: string;
  remaining_percent?: number;
  /** About, from the percentage and the spool's full weight. */
  remaining_g?: number;
  active?: true;
}

/**
 * A tray's colour comes as RRGGBBAA. Natural and clear filament has no colour: "00000000", which is
 * not black. `hex` stands for it where colours are compared: white is the closest.
 */
function trayColor(raw: unknown): { hex: string; transparent: boolean } | undefined {
  if (typeof raw !== "string" || !/^[0-9a-f]{6}/i.test(raw)) return undefined;
  const hex = `#${raw.slice(0, 6).toUpperCase()}`;
  const transparent = raw.slice(6, 8) === "00";
  return { hex: transparent && hex === "#000000" ? "#FFFFFF" : hex, transparent };
}

/** What is left on a spool. Only spools with a Bambu RFID tag are measured; others report 0 or -1. */
function remaining(tray: Tray): { percent: number; grams?: number } | undefined {
  const percent = Number(tray.remain);
  if (!/[1-9a-f]/i.test(String(tray.tag_uid ?? "")) || !(percent >= 0)) return undefined;
  const full = Number(tray.tray_weight);
  return { percent, ...(full > 0 ? { grams: Math.round((full * percent) / 100) } : {}) };
}

function filament(tray: Tray | undefined, slot: string, activeId: unknown): FilamentEntry | null {
  if (!tray?.tray_type) return null;
  const entry: FilamentEntry = { slot, type: tray.tray_type };
  if (tray.tray_sub_brands) entry.name = tray.tray_sub_brands;
  const color = trayColor(tray.tray_color);
  if (color) entry.color = color.transparent ? "transparent" : color.hex;
  const left = remaining(tray);
  if (left) entry.remaining_percent = left.percent;
  if (left?.grams !== undefined) entry.remaining_g = left.grams;
  if (activeId !== undefined && String(tray.id) === String(activeId)) entry.active = true;
  return entry;
}

/**
 * The spool outside the AMS. A printer always reports one, even with nothing on the holder, so
 * next to an AMS it only counts while the printer prints from it.
 */
export function externalSpool(report: RawReport): Tray | undefined {
  const spool: Tray = { id: "254", ...report.vt_tray };
  const hasAms = (report.ams?.ams ?? []).length > 0;
  return !hasAms || String(report.ams?.tray_now) === String(spool.id) ? spool : undefined;
}

/**
 * The number a printer uses for a slot everywhere (tray_now, ams_mapping): 0–15 for up to four AMS
 * units with four slots, the unit's own id (128 and up) for the single-slot AMS HT.
 */
export function slotId(unit: string | number, tray: string | number): number {
  return Number(unit) >= 128 ? Number(unit) : Number(unit) * 4 + Number(tray);
}

/** "AMS 1 slot 2", "AMS HT 1", "external spool" */
export function slotName(id: number): string {
  if (id >= 254) return "external spool";
  if (id >= 128) return `AMS HT ${id - 127}`;
  return `AMS ${Math.floor(id / 4) + 1} slot ${(id % 4) + 1}`;
}

export interface LoadedSpool {
  id: number;
  type: string;
  /** Bambu's filament id, e.g. "GFA00"; missing for spools set by hand without a preset. */
  filamentId?: string;
  /** "#RRGGBB"; for a transparent filament the colour it is compared as. */
  color?: string;
  transparent?: true;
  /** Grams left on a spool with a Bambu RFID tag, to about 1 % of the full spool. */
  remaining_g?: number;
  active: boolean;
}

/** Every spool the printer knows the material of: the AMS slots, then the external one. */
export function loadedSpools(report: RawReport): LoadedSpool[] {
  const now = String(report.ams?.tray_now ?? "");
  const spools: LoadedSpool[] = [];
  const add = (tray: Tray, id: number) => {
    if (!tray.tray_type) return;
    const color = trayColor(tray.tray_color);
    const grams = remaining(tray)?.grams;
    spools.push({
      id,
      type: tray.tray_type,
      ...(tray.tray_info_idx ? { filamentId: tray.tray_info_idx } : {}),
      ...(color ? { color: color.hex } : {}),
      ...(color?.transparent ? { transparent: true as const } : {}),
      ...(grams !== undefined ? { remaining_g: grams } : {}),
      active: now === String(id),
    });
  };
  for (const unit of report.ams?.ams ?? [])
    for (const tray of unit.tray ?? []) add(tray, slotId(unit.id, tray.id ?? 0));
  const external = externalSpool(report);
  if (external) add(external, 254);
  return spools;
}

/**
 * What the printer has noted for the external spool, also next to an AMS, where the status leaves
 * it out until it is in use. Undefined when no material is set.
 */
export function externalMaterial(report: RawReport): LoadedSpool | undefined {
  return loadedSpools({ vt_tray: { ...report.vt_tray, id: "254" } })[0];
}

/** The hotends of a printer with more than one; empty for all others. */
export function hotends(report: RawReport): NozzleStatus[] {
  const heads = report.device?.extruder?.info ?? [];
  if (!Array.isArray(heads) || heads.length < 2) return [];
  const nozzles = report.device?.nozzle?.info ?? [];
  const active = (Number(report.device?.extruder?.state ?? 0) >> 4) & 0xf;
  return heads.map((head) => {
    const id = Number(head.id ?? 0);
    const nozzle = nozzles.find((n) => Number(n.id) === id);
    const packed = Number(head.temp ?? 0);
    const out: NozzleStatus = { side: id === 0 ? "right" : "left" };
    if (Number(nozzle?.diameter) > 0) out.diameter_mm = Number(nozzle!.diameter);
    // Current and target temperature share one number: low and high 16 bits.
    if (packed > 0) out.temp_c = { now: packed & 0xffff, target: packed >>> 16 };
    if (id === active) out.active = true;
    return out;
  });
}

export interface NozzleStatus {
  side: "left" | "right";
  diameter_mm?: number;
  temp_c?: { now: number; target: number };
  active?: true;
}

export interface AmsStatus {
  unit: string;
  humidity_percent?: number;
  /** 1 (wet) to 5 (dry), the printer's own scale. */
  humidity_level?: number;
  temp_c?: number;
}

/** Humidity and temperature per AMS. The AMS lite has no sensors and reports a temperature of 0. */
export function amsStatus(report: RawReport): AmsStatus[] {
  const out: AmsStatus[] = [];
  for (const unit of report.ams?.ams ?? []) {
    const temp = Number(unit.temp);
    const percent = Number(unit.humidity_raw);
    const level = Number(unit.humidity);
    if (!(temp > 0)) continue;
    const id = Number(unit.id);
    out.push({
      unit: id >= 128 ? `AMS HT ${id - 127}` : `AMS ${id + 1}`,
      ...(percent > 0 ? { humidity_percent: percent } : {}),
      ...(level >= 1 && level <= 5 ? { humidity_level: level } : {}),
      temp_c: Math.round(temp * 10) / 10,
    });
  }
  return out;
}

/** Looks up what an error code means; undefined when it is not known (src/studio/hms.ts). */
export type ErrorText = (kind: "hms" | "print", code: string) => string | undefined;

export interface StatusSummary {
  state: string;
  note?: string;
  job?: string;
  last_job?: string;
  /** Set while the printer calibrates itself instead of printing. */
  calibration?: { step?: number; steps?: number };
  stage?: string;
  progress_percent?: number;
  layer?: string;
  remaining_min?: number;
  finishes_at?: string;
  speed?: string;
  nozzle_c?: { now: number; target: number };
  bed_c?: { now: number; target: number };
  chamber_c?: number;
  nozzle?: string;
  /** Printers with two hotends (H2D). */
  nozzles?: NozzleStatus[];
  fans_percent?: { part?: number; aux?: number; chamber?: number };
  filaments?: FilamentEntry[];
  ams?: AmsStatus[];
  errors?: string[];
  /** Messages about the software talking to the printer; they do not affect the print. */
  notices?: string[];
  light?: string;
  wifi?: string;
}

/** Local time as "2026-12-21 20:15". */
const localMinute = (d: Date) => d.toLocaleString("sv-SE").slice(0, 16);

/** "on", "off" or "flashing"; undefined when the report does not say. */
export const chamberLight = (r: RawReport): string | undefined =>
  (r.lights_report ?? []).find((l) => l.node === "chamber_light")?.mode;

export function summarizeReport(
  r: RawReport,
  partial: boolean,
  now = new Date(),
  explain: ErrorText = () => undefined,
): StatusSummary {
  const out: StatusSummary = { state: typeof r.gcode_state === "string" ? r.gcode_state : "UNKNOWN" };
  const active = ACTIVE_STATES.has(out.state);
  if (partial) out.note = "The printer sent no full report in time; fields may be missing.";

  const calibrating = isCalibration(r);
  if (calibrating) out[active ? "job" : "last_job"] = "calibration";
  else if (r.subtask_name) out[active ? "job" : "last_job"] = r.subtask_name;
  if (calibrating && active) {
    const steps = Array.isArray(r.stg) ? r.stg : [];
    const at = steps.indexOf(Number(r.stg_cur));
    out.calibration = at >= 0 ? { step: at + 1, steps: steps.length } : {};
  }
  if (active) {
    if (r.stg_cur !== undefined && STAGES[r.stg_cur]) out.stage = STAGES[r.stg_cur];
    if (r.mc_percent !== undefined) out.progress_percent = Number(r.mc_percent);
    if (r.total_layer_num) out.layer = `${r.layer_num ?? 0}/${r.total_layer_num}`;
    if (r.mc_remaining_time !== undefined && !calibrating) {
      out.remaining_min = Number(r.mc_remaining_time);
      out.finishes_at = localMinute(new Date(now.getTime() + out.remaining_min * 60000));
    }
    if (r.spd_lvl !== undefined && SPEED_LEVELS[r.spd_lvl]) out.speed = SPEED_LEVELS[r.spd_lvl];
  }

  if (r.nozzle_temper !== undefined) out.nozzle_c = temp(r.nozzle_temper, r.nozzle_target_temper);
  if (r.bed_temper !== undefined) out.bed_c = temp(r.bed_temper, r.bed_target_temper);
  // Printers without a chamber sensor (A1, P1) report 0, 5 or nothing.
  if (Number(r.chamber_temper) > 0 && Number(r.chamber_temper) !== 5)
    out.chamber_c = Math.round(Number(r.chamber_temper) * 10) / 10;
  if (r.nozzle_diameter)
    out.nozzle = [`${r.nozzle_diameter} mm`, r.nozzle_type].filter(Boolean).join(" ").replaceAll("_", " ");

  if (active) {
    const fans: StatusSummary["fans_percent"] = {};
    if (r.cooling_fan_speed !== undefined) fans.part = fanPercent(r.cooling_fan_speed);
    if (r.big_fan1_speed !== undefined) fans.aux = fanPercent(r.big_fan1_speed);
    if (r.big_fan2_speed !== undefined) fans.chamber = fanPercent(r.big_fan2_speed);
    if (Object.keys(fans).length > 0) out.fans_percent = fans;
  }

  const filaments: FilamentEntry[] = [];
  const activeTray = r.ams?.tray_now;
  for (const unit of r.ams?.ams ?? []) {
    for (const tray of unit.tray ?? []) {
      const id = slotId(unit.id, tray.id ?? 0);
      const entry = filament({ ...tray, id }, slotName(id), activeTray);
      if (entry) filaments.push(entry);
    }
  }
  const external = filament(externalSpool(r), "external spool", activeTray);
  if (external) filaments.push(external);
  if (filaments.length > 0) out.filaments = filaments;
  const units = amsStatus(r);
  if (units.length > 0) out.ams = units;
  const heads = hotends(r);
  if (heads.length > 0) out.nozzles = heads;

  const errors: string[] = [];
  const notices: string[] = [];
  const describe = (kind: "hms" | "print", label: string, code: string) => {
    const text = explain(kind, code);
    return `${label} ${code}${text ? `: ${text}` : ""}`;
  };
  if (Number(r.print_error) > 0) errors.push(describe("print", "print error", code8(Number(r.print_error))));
  for (const h of r.hms ?? [])
    (isSoftwareNotice(h) ? notices : errors).push(
      describe("hms", "HMS", `${code8(Number(h.attr))}-${code8(Number(h.code))}`),
    );
  if (errors.length > 0) out.errors = errors;
  if (notices.length > 0) out.notices = notices;

  const lamp = chamberLight(r);
  if (lamp) out.light = lamp;
  if (r.wifi_signal) out.wifi = r.wifi_signal;
  return out;
}

/** One line per printer for the text the model reads; the JSON carries the details. */
export function statusLine(name: string, s: StatusSummary): string {
  const parts = [`${name}: ${s.state}`];
  const { calibration: cal } = s;
  if (cal) parts.push(`calibrating itself${cal.step ? `, step ${cal.step} of ${cal.steps}` : ""}`);
  else if (s.job) parts.push(`"${s.job}"`);
  else if (s.last_job) parts.push(`last job "${s.last_job}"`);
  if (s.stage && s.stage !== "printing") parts.push(s.stage);
  if (s.progress_percent !== undefined) parts.push(`${s.progress_percent} %`);
  if (s.layer) parts.push(`layer ${s.layer}`);
  if (s.remaining_min !== undefined) parts.push(`${s.remaining_min} min left (done ~${s.finishes_at})`);
  if (s.nozzle_c) parts.push(`nozzle ${s.nozzle_c.now}/${s.nozzle_c.target} °C`);
  if (s.nozzles)
    parts.push(
      s.nozzles
        .map(
          (n) =>
            `${n.side} nozzle${n.diameter_mm ? ` ${n.diameter_mm} mm` : ""}${n.temp_c ? ` ${n.temp_c.now}/${n.temp_c.target} °C` : ""}`,
        )
        .join(", "),
    );
  if (s.bed_c) parts.push(`bed ${s.bed_c.now}/${s.bed_c.target} °C`);
  if (s.errors?.length) parts.push(`errors: ${s.errors.join(", ")}`);
  if (s.notices?.length) parts.push(`notices, not about the print: ${s.notices.join(", ")}`);
  return parts.join(", ");
}

export interface SlicingFacts {
  nozzle?: number;
  nozzleType?: string;
  loadedFilamentId?: string;
  /** Two hotends with different diameters: Bambu Studio's presets expect the same on both. */
  mixedNozzles?: number[];
}

/** What slicing needs from a report: the nozzle and the id of the spool the printer would print with. */
export function slicingFacts(report: RawReport): SlicingFacts {
  const spools = loadedSpools(report);
  const loaded = spools.find((spool) => spool.active) ?? (spools.length === 1 ? spools[0] : undefined);
  const heads = hotends(report);
  const diameters = [...new Set(heads.map((h) => h.diameter_mm).filter(Boolean))];
  return {
    nozzle: Number(report.nozzle_diameter) || diameters[0] || undefined,
    nozzleType: typeof report.nozzle_type === "string" ? report.nozzle_type : undefined,
    loadedFilamentId: loaded?.filamentId,
    ...(diameters.length > 1 ? { mixedNozzles: diameters as number[] } : {}),
  };
}
