/**
 * Reads what a .3mf or sliced .gcode.3mf holds without Bambu Studio: the plates with print time,
 * filament and warnings (slice_info.config), the presets and the settings changed from them
 * (project_settings.config), the objects (3D/3dmodel.model) and the plate thumbnail.
 */
import { stat } from "node:fs/promises";
import path from "node:path";
import { UserError } from "../errors.js";
import { readArchive } from "./archive.js";
import { decodeXml, sliceWarnings } from "./messages.js";
import { PROJECT_SETTINGS, printDuration, SLICE_INFO, xmlAttribute } from "./slicer.js";

export interface PlateInfo {
  index: number;
  print_time?: string;
  print_seconds?: number;
  weight_g?: number;
  filaments: {
    id: number;
    type?: string;
    color?: string;
    used_g?: number;
    used_m?: number;
    tray_info_idx?: string;
  }[];
  objects: string[];
  warnings: string[];
  support_used?: boolean;
  outside?: boolean;
  gcode?: string;
}

export interface Inspection {
  file: string;
  size_kb: number;
  sliced: boolean;
  slicer_version?: string;
  printer?: string;
  printer_model?: string;
  nozzle_mm?: number;
  process?: string;
  filaments?: string[];
  plate_type?: string;
  layer_height?: number;
  infill?: string;
  wall_loops?: number;
  support?: boolean;
  brim?: string;
  changed_settings?: { process: string[]; filament: string[] };
  plates: PlateInfo[];
  objects?: string[];
  thumbnail?: { entry: string; png: Uint8Array };
}

const first = (value: unknown) => ([] as unknown[]).concat(value ?? [])[0];
const decode = (bytes: Uint8Array | undefined) => (bytes ? new TextDecoder().decode(bytes) : "");
const attr = (tag: string, name: string) => {
  const value = new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];
  return value === undefined ? undefined : decodeXml(value);
};
const num = (value: unknown) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
};

export function parseSliceInfo(xml: string): PlateInfo[] {
  const plates: PlateInfo[] = [];
  for (const [, body] of xml.matchAll(/<plate>([\s\S]*?)<\/plate>/g)) {
    const plate: PlateInfo = {
      index: Number(xmlAttribute(body!, "index") ?? plates.length + 1),
      filaments: [],
      objects: [],
      warnings: [],
    };
    const seconds = num(xmlAttribute(body!, "prediction"));
    const time = printDuration(seconds);
    if (time) {
      plate.print_time = time;
      plate.print_seconds = Math.round(seconds!);
    }
    const weight = num(xmlAttribute(body!, "weight"));
    if (weight && weight > 0) plate.weight_g = weight;
    const support = xmlAttribute(body!, "support_used");
    if (support) plate.support_used = support === "true";
    const outside = xmlAttribute(body!, "outside");
    if (outside === "true") plate.outside = true;
    for (const [tag] of body!.matchAll(/<filament [^>]*\/?>/g)) {
      plate.filaments.push({
        id: Number(attr(tag, "id")),
        ...(attr(tag, "type") ? { type: attr(tag, "type") } : {}),
        ...(attr(tag, "color") ? { color: attr(tag, "color") } : {}),
        ...(num(attr(tag, "used_g")) ? { used_g: num(attr(tag, "used_g")) } : {}),
        ...(num(attr(tag, "used_m")) ? { used_m: num(attr(tag, "used_m")) } : {}),
        ...(attr(tag, "tray_info_idx") ? { tray_info_idx: attr(tag, "tray_info_idx") } : {}),
      });
    }
    for (const [tag] of body!.matchAll(/<object [^>]*\/?>/g)) {
      const name = attr(tag, "name");
      if (name && attr(tag, "skipped") !== "true") plate.objects.push(name);
    }
    plate.warnings = sliceWarnings(body!);
    plates.push(plate);
  }
  return plates;
}

/** Object names of a 3MF's model file (`<object ... name="...">`). */
export function parseModelObjects(xml: string): string[] {
  return [...xml.matchAll(/<object\b[^>]*>/g)]
    .map(([tag]) => attr(tag, "name"))
    .filter((n): n is string => Boolean(n));
}

/** Pictures of the first plate or the whole project, best first. */
const THUMBNAILS = [
  "Metadata/plate_1.png",
  "Metadata/thumbnail.png",
  "Metadata/plate_1_small.png",
  "Auxiliaries/.thumbnails/thumbnail_middle.png",
  "Auxiliaries/.thumbnails/thumbnail_3mf.png",
];

/** `plate`: whose picture to read. Default: the first one. */
export async function inspect3mf(file: string, plate?: number): Promise<Inspection> {
  const pictures =
    plate === undefined ? THUMBNAILS : [`Metadata/plate_${plate}.png`, `Metadata/plate_${plate}_small.png`];
  if (!path.isAbsolute(file)) throw new UserError("Give the file as an absolute path.");
  const info = await stat(file).catch(() => undefined);
  if (!info?.isFile()) throw new UserError(`There is no file at ${file}.`);
  if (!/\.3mf$/i.test(file)) throw new UserError("Only .3mf and .gcode.3mf files can be inspected.");

  let entries: Record<string, Uint8Array>;
  try {
    entries = await readArchive(
      file,
      (n) => n === SLICE_INFO || n === PROJECT_SETTINGS || n === "3D/3dmodel.model" || pictures.includes(n),
    );
  } catch (e) {
    throw new UserError(`${file} is not a readable 3MF (ZIP) file: ${(e as Error).message}`);
  }
  const sliceInfo = decode(entries[SLICE_INFO]);
  const plates = parseSliceInfo(sliceInfo);
  const out: Inspection = {
    file,
    size_kb: Math.round(info.size / 1024),
    sliced: plates.some((p) => p.print_seconds !== undefined),
    plates,
  };
  const version = /X-BBL-Client-Version" value="([^"]*)"/.exec(sliceInfo)?.[1];
  if (version) out.slicer_version = version;

  let settings: Record<string, unknown> | undefined;
  try {
    settings = entries[PROJECT_SETTINGS] ? JSON.parse(decode(entries[PROJECT_SETTINGS])) : undefined;
  } catch {
    settings = undefined;
  }
  if (settings) {
    const s = settings;
    const str = (key: string) => {
      const v = first(s[key]);
      return v === undefined || v === "" ? undefined : String(v);
    };
    if (str("printer_settings_id")) out.printer = str("printer_settings_id");
    if (str("printer_model")) out.printer_model = str("printer_model");
    if (num(str("nozzle_diameter"))) out.nozzle_mm = num(str("nozzle_diameter"));
    if (str("print_settings_id")) out.process = str("print_settings_id");
    const filaments = ([] as unknown[])
      .concat(s.filament_settings_id ?? [])
      .map(String)
      .filter(Boolean);
    if (filaments.length) out.filaments = filaments;
    if (str("curr_bed_type")) out.plate_type = str("curr_bed_type");
    if (num(str("layer_height"))) out.layer_height = num(str("layer_height"));
    if (str("sparse_infill_density")) out.infill = str("sparse_infill_density");
    if (num(str("wall_loops")) !== undefined) out.wall_loops = num(str("wall_loops"));
    if (str("enable_support") !== undefined) out.support = str("enable_support") === "1";
    if (str("brim_type")) out.brim = str("brim_type");
    const diff = ([] as unknown[]).concat(s.different_settings_to_system ?? []).map(String);
    const split = (v: string | undefined) => (v ? v.split(";").filter(Boolean) : []);
    if (diff.some(Boolean)) out.changed_settings = { process: split(diff[0]), filament: split(diff[1]) };
  }
  if (!out.sliced) {
    const objects = parseModelObjects(decode(entries["3D/3dmodel.model"]));
    if (objects.length) out.objects = objects;
  }
  const thumb = pictures.find((n) => entries[n]?.length);
  if (thumb) out.thumbnail = { entry: thumb, png: entries[thumb]! };
  return out;
}

/** The text the model reads. */
export function describeInspection(i: Inspection): string {
  const lines = [`${path.basename(i.file)} (${i.size_kb} KB): ${i.sliced ? "sliced" : "not sliced"}.`];
  const preset = [i.printer, i.process, i.filaments?.join(" + "), i.plate_type].filter(Boolean);
  if (preset.length) lines.push(`Presets: ${preset.join(" · ")}.`);
  const facts = [
    i.layer_height && `layer ${i.layer_height} mm`,
    i.infill && `infill ${i.infill}`,
    i.wall_loops !== undefined && `${i.wall_loops} walls`,
    i.support !== undefined && (i.support ? "supports on" : "no supports"),
    i.brim && i.brim !== "no_brim" && `brim ${i.brim}`,
  ].filter(Boolean);
  if (facts.length) lines.push(`Settings: ${facts.join(", ")}.`);
  if (i.changed_settings && (i.changed_settings.process.length || i.changed_settings.filament.length)) {
    lines.push(
      `Changed from the presets: ${[...i.changed_settings.process, ...i.changed_settings.filament].join(", ")}.`,
    );
  }
  for (const p of i.plates) {
    if (p.print_seconds === undefined && !p.filaments.length) continue;
    const parts = [`Plate ${p.index}`];
    if (p.print_time) parts.push(p.print_time);
    if (p.weight_g) parts.push(`${p.weight_g} g`);
    const fil = p.filaments.map((f) =>
      [f.type, f.color, f.used_g && `${f.used_g} g`].filter(Boolean).join(" "),
    );
    if (fil.length) parts.push(`filament: ${fil.join("; ")}`);
    if (p.objects.length) parts.push(`objects: ${p.objects.join(", ")}`);
    if (p.support_used) parts.push("uses supports");
    if (p.outside) parts.push("an object lies outside the plate");
    if (p.warnings.length) parts.push(`warnings: ${p.warnings.join(" ").replace(/\.$/, "")}`);
    lines.push(`${parts.join(", ")}.`);
  }
  if (i.objects?.length) lines.push(`Objects: ${i.objects.join(", ")}.`);
  return lines.join("\n");
}
