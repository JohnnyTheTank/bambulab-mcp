/**
 * Turns a printer's raw MQTT report into the summary the model reads, and into the facts slicing
 * needs. Pure functions: tested with recorded reports, no printer involved.
 */

/** A printer's `print` report, merged from full and partial pushes. Field names are Bambu's. */
export type RawReport = Record<string, unknown> & {
  gcode_state?: string;
  subtask_name?: string;
  stg_cur?: number;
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
};

export interface Tray {
  id?: string | number;
  tray_type?: string;
  tray_sub_brands?: string;
  tray_color?: string;
  tray_info_idx?: string;
  tag_uid?: string;
  remain?: number | string;
}
export interface AmsUnit {
  id: string | number;
  humidity?: string;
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

export const STAGES: Record<number, string> = {
  0: "printing",
  1: "auto bed leveling",
  2: "preheating bed",
  3: "sweeping XY mech mode",
  4: "changing filament",
  5: "M400 pause",
  6: "paused: filament runout",
  7: "heating hotend",
  8: "calibrating extrusion",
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
  19: "calibrating extrusion flow",
  20: "paused: nozzle temperature malfunction",
  21: "paused: bed temperature malfunction",
  22: "unloading filament",
  23: "paused: skipped step",
  24: "loading filament",
  25: "calibrating motor noise",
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
};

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
  color?: string;
  remaining_percent?: number;
  active?: true;
}

function filament(tray: Tray | undefined, slot: string, activeId: unknown): FilamentEntry | null {
  if (!tray?.tray_type) return null;
  const entry: FilamentEntry = { slot, type: tray.tray_type };
  if (tray.tray_sub_brands) entry.name = tray.tray_sub_brands;
  if (typeof tray.tray_color === "string" && tray.tray_color.length >= 6)
    entry.color = `#${tray.tray_color.slice(0, 6)}`;
  // Only spools with a Bambu RFID tag are measured; others report 0 or -1.
  const tagged = /[1-9a-f]/i.test(String(tray.tag_uid ?? ""));
  if (tagged && Number(tray.remain) >= 0) entry.remaining_percent = Number(tray.remain);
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

export interface StatusSummary {
  state: string;
  note?: string;
  job?: string;
  last_job?: string;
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
  fans_percent?: { part?: number; aux?: number; chamber?: number };
  filaments?: FilamentEntry[];
  errors?: string[];
  light?: string;
  wifi?: string;
}

/** Local time as "2026-12-21 20:15". */
const localMinute = (d: Date) => d.toLocaleString("sv-SE").slice(0, 16);

export function summarizeReport(r: RawReport, partial: boolean, now = new Date()): StatusSummary {
  const out: StatusSummary = { state: typeof r.gcode_state === "string" ? r.gcode_state : "UNKNOWN" };
  const active = ACTIVE_STATES.has(out.state);
  if (partial) out.note = "The printer sent no full report in time; fields may be missing.";

  if (r.subtask_name) out[active ? "job" : "last_job"] = r.subtask_name;
  if (active) {
    if (r.stg_cur !== undefined && STAGES[r.stg_cur]) out.stage = STAGES[r.stg_cur];
    if (r.mc_percent !== undefined) out.progress_percent = Number(r.mc_percent);
    if (r.total_layer_num) out.layer = `${r.layer_num ?? 0}/${r.total_layer_num}`;
    if (r.mc_remaining_time !== undefined) {
      out.remaining_min = Number(r.mc_remaining_time);
      out.finishes_at = localMinute(new Date(now.getTime() + out.remaining_min * 60000));
    }
    if (r.spd_lvl !== undefined && SPEED_LEVELS[r.spd_lvl]) out.speed = SPEED_LEVELS[r.spd_lvl];
  }

  if (r.nozzle_temper !== undefined) out.nozzle_c = temp(r.nozzle_temper, r.nozzle_target_temper);
  if (r.bed_temper !== undefined) out.bed_c = temp(r.bed_temper, r.bed_target_temper);
  // Printers without a chamber sensor (A1, P1) report 0 or nothing.
  if (Number(r.chamber_temper) > 0) out.chamber_c = Math.round(Number(r.chamber_temper) * 10) / 10;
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
      const globalId = Number(unit.id) * 4 + Number(tray.id);
      const entry = filament(
        { ...tray, id: globalId },
        `AMS ${Number(unit.id) + 1} slot ${Number(tray.id) + 1}`,
        activeTray,
      );
      if (entry) filaments.push(entry);
    }
  }
  const external = filament(externalSpool(r), "external spool", activeTray);
  if (external) filaments.push(external);
  if (filaments.length > 0) out.filaments = filaments;

  const errors: string[] = [];
  if (Number(r.print_error) > 0) errors.push(`print error ${code8(Number(r.print_error))}`);
  for (const h of r.hms ?? []) errors.push(`HMS ${code8(Number(h.attr))}-${code8(Number(h.code))}`);
  if (errors.length > 0) out.errors = errors;

  const lamp = (r.lights_report ?? []).find((l) => l.node === "chamber_light");
  if (lamp) out.light = lamp.mode;
  if (r.wifi_signal) out.wifi = r.wifi_signal;
  return out;
}

/** One line per printer for the text the model reads; the JSON carries the details. */
export function statusLine(name: string, s: StatusSummary): string {
  const parts = [`${name}: ${s.state}`];
  if (s.job) parts.push(`"${s.job}"`);
  else if (s.last_job) parts.push(`last job "${s.last_job}"`);
  if (s.stage && s.stage !== "printing") parts.push(s.stage);
  if (s.progress_percent !== undefined) parts.push(`${s.progress_percent} %`);
  if (s.layer) parts.push(`layer ${s.layer}`);
  if (s.remaining_min !== undefined) parts.push(`${s.remaining_min} min left (done ~${s.finishes_at})`);
  if (s.nozzle_c) parts.push(`nozzle ${s.nozzle_c.now}/${s.nozzle_c.target} °C`);
  if (s.bed_c) parts.push(`bed ${s.bed_c.now}/${s.bed_c.target} °C`);
  if (s.errors?.length) parts.push(`errors: ${s.errors.join(", ")}`);
  return parts.join(", ");
}

export interface SlicingFacts {
  nozzle?: number;
  nozzleType?: string;
  loadedFilamentId?: string;
}

/** What slicing needs from a report: the nozzle and the id of the spool the printer would print with. */
export function slicingFacts(report: RawReport): SlicingFacts {
  const spools: { id: string; filamentId?: string }[] = [];
  for (const unit of report.ams?.ams ?? []) {
    for (const tray of unit.tray ?? []) {
      if (tray.tray_type)
        spools.push({ id: String(Number(unit.id) * 4 + Number(tray.id)), filamentId: tray.tray_info_idx });
    }
  }
  const external = externalSpool(report);
  if (external?.tray_type) spools.push({ id: String(external.id), filamentId: external.tray_info_idx });
  const active = spools.find((spool) => spool.id === String(report.ams?.tray_now));
  const loaded = active ?? (spools.length === 1 ? spools[0] : undefined);
  return {
    nozzle: Number(report.nozzle_diameter) || undefined,
    nozzleType: typeof report.nozzle_type === "string" ? report.nozzle_type : undefined,
    loadedFilamentId: loaded?.filamentId || undefined,
  };
}
