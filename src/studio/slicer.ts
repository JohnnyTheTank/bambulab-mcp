/**
 * Slices a model with the Bambu Studio command line for one of the configured printers.
 *
 * Bambu Studio's bundled presets inherit from each other, and its command line does not resolve
 * that: a preset passed as it is gives a partial config. So the machine, process and filament
 * presets are merged with their parents (src/studio/presets.ts) and written to temporary files for
 * the command line. The result is completed afterwards so Bambu Studio's window keeps its settings.
 */
import { execFile } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { UserError } from "../errors.js";
import type { LoadedSpool } from "../printer/status.js";
import { PLATES, type Plate } from "../printers.js";
import { patchArchive, readArchive } from "./archive.js";
import { METADATA_KEYS, type PresetLibrary } from "./presets.js";

export const MODEL_EXTENSIONS = [".stl", ".3mf", ".step", ".stp", ".obj"];

/** Rockwell hardness of the nozzle types a printer reports, as Bambu Studio compares them with a filament's need. */
const NOZZLE_HRC: Record<string, number> = { stainless_steel: 20, hardened_steel: 55, tungsten_carbide: 85 };

/** What the command line's exit codes mean (libslic3r/Utils.hpp); the process exits with the low byte. */
export const EXIT_REASONS: Record<number, string> = {
  [-5]: "a settings file could not be read",
  [-6]: "the model file could not be read",
  [-17]: "the process preset does not fit the printer",
  [-21]: "arranging the model on the plate failed",
  [-50]: "the plate is empty or the model does not fit on it",
  [-51]: "the settings failed the slicer's own checks",
  [-52]: "the model extends over the edge of the bed",
  [-61]: "the filament cannot be printed on the chosen plate type",
  [-68]: "the filament cannot be printed with this nozzle",
  [-100]: "slicing the model failed",
  [-104]: "the print goes outside the printable area, usually through a support, brim or skirt",
};

export function exitReason(code: number): string | undefined {
  for (const [value, reason] of Object.entries(EXIT_REASONS)) {
    if (Number(value) === code || (Number(value) & 0xff) === code) return reason;
  }
  return undefined;
}

export const PROJECT_SETTINGS = "Metadata/project_settings.config";
export const MODEL_SETTINGS = "Metadata/model_settings.config";
export const SLICE_INFO = "Metadata/slice_info.config";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  /** The time limit ran out and the process was stopped. */
  timedOut?: boolean;
}

/** Starts Bambu Studio's command line; tests replace it with a fake that writes the result files. */
export type StudioRunner = (
  bin: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number; signal?: AbortSignal },
) => Promise<RunResult>;

export const runStudio: StudioRunner = (bin, args, { cwd, timeoutMs, signal }) =>
  new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      { cwd, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, signal, windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) return resolve({ code: 0, stdout: String(stdout), stderr: String(stderr) });
        if (error.name === "AbortError") return reject(error);
        const e = error as NodeJS.ErrnoException & { killed?: boolean; code?: unknown };
        if (e.code === "ENOENT") return reject(new UserError(`Bambu Studio could not be started (${bin}).`));
        resolve({
          code: typeof e.code === "number" ? e.code : -1,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          timedOut: Boolean(e.killed),
        });
      },
    );
  });

type SettingValue = string | number | boolean;
/** A list holds one value per filament. */
type SettingInput = SettingValue | SettingValue[];

const settingText = (value: SettingValue) =>
  typeof value === "boolean" ? (value ? "1" : "0") : String(value);

/** Presets hold some settings once per filament or extruder; a changed value takes the same shape. */
const settingValue = (value: SettingValue, current: unknown) =>
  Array.isArray(current) ? current.map(() => settingText(value)) : settingText(value);

/** "25%" and "25 %" are the same, and so are 3 and "3". */
export function sameSetting(used: unknown, wanted: unknown): boolean {
  const [a, b] = [String(used).trim(), String(wanted).trim()];
  if (a === b) return true;
  const [x, y] = [Number(a.replace(/\s*%$/, "")), Number(b.replace(/\s*%$/, ""))];
  return a.endsWith("%") === b.endsWith("%") && Number.isFinite(x) && x === y;
}

const first = (value: unknown) => ([] as unknown[]).concat(value ?? [])[0];

export const xmlAttribute = (xml: string, key: string) =>
  new RegExp(`<metadata key="${key}" value="([^"]*)"`).exec(xml)?.[1];

/** "2 h 5 min" / "12 min" */
export function printDuration(seconds: unknown): string | undefined {
  const total = Math.round(Number(seconds));
  if (!Number.isFinite(total) || total <= 0) return undefined;
  const hours = Math.floor(total / 3600);
  const minutes = Math.round((total % 3600) / 60);
  return hours > 0 ? `${hours} h ${minutes} min` : `${minutes} min`;
}

/**
 * Writes the plate type into the plate of model_settings.config, unless it already names one.
 * Bambu Studio's window otherwise takes the plate it used last with that printer.
 */
export function withPlateType(modelSettings: string, plate: string): string {
  if (/key="bed_type"/.test(modelSettings)) return modelSettings;
  const out = modelSettings.replace(
    /^(\s*)<metadata key="plater_name"[^>]*>/m,
    `$&\n$1<metadata key="bed_type" value="${plate}"/>`,
  );
  if (!out.includes('key="bed_type"'))
    throw new UserError("The sliced file has no plate to write the plate type to.");
  return out;
}

export interface SliceJob {
  /** The name in the printer list, used in the output file's name. */
  printerName: string;
  /** Bambu Studio's model name, e.g. "A1 mini". */
  model: string;
  /** Nozzle diameter in mm. */
  nozzle: number;
  /** e.g. "hardened_steel"; only used to warn about abrasive filament. */
  nozzleType?: string;
  /** The model to slice: absolute path. */
  file: string;
  /** Process preset or layer height. */
  process?: string;
  /** Filament presets, families or materials: filament 1, 2, … of the print. Default: the loaded one. */
  filaments?: string[];
  /** Which of `filaments` prints `file`; only for models without their own assignment. Default 1. */
  fileFilament?: number;
  /** Further models for the same plate, each with the number of its filament. */
  moreFiles?: { file: string; filament?: number }[];
  /** Joins all files into one object, each part where it was modelled. */
  assemble?: boolean;
  /** The id the printer reports for its loaded spool. */
  loadedFilamentId?: string;
  /** Loaded spools, for the colours of the filaments. */
  spools?: LoadedSpool[];
  plate?: string;
  /** Process or filament settings to change. */
  settings?: Record<string, SettingInput>;
  autoOrient?: boolean;
  /** Where to write the sliced file; default next to the model. */
  output?: string;
  /** Replace an existing output file. */
  overwrite?: boolean;
}

export interface SliceSummary {
  output: string;
  printer: string;
  process: string;
  filament: string;
  filament_source: string;
  /** All filament presets, when the print was given more than one. */
  filaments?: string[];
  plate: string;
  changed_settings?: Record<string, string>;
  print_time?: string;
  print_seconds?: number;
  filament_g?: number;
  filament_m?: number;
  warnings?: string[];
  notes?: string[];
}

export interface SliceDeps {
  bin: string;
  presets: PresetLibrary;
  timeoutMs: number;
  run?: StudioRunner;
  signal?: AbortSignal;
}

async function checkModelFile(file: string) {
  if (!path.isAbsolute(file)) throw new UserError("Give the model as an absolute path.");
  const info = await stat(file).catch(() => undefined);
  if (!info?.isFile()) throw new UserError(`There is no file at ${file}.`);
  if (/\.gcode\.3mf$/i.test(file))
    throw new UserError("This file is already sliced. Give the model it was sliced from.");
  const extension = path.extname(file).toLowerCase();
  if (!MODEL_EXTENSIONS.includes(extension)) {
    throw new UserError(
      `Cannot slice a ${extension || "file without extension"}. Supported: ${MODEL_EXTENSIONS.join(", ")}.`,
    );
  }
}

export function defaultOutput(file: string, printerName: string): string {
  const ext = path.extname(file);
  return path.join(path.dirname(file), `${path.basename(file, ext)}-${printerName}.gcode.3mf`);
}

/** Bambu's own limit: four AMS units with four slots. */
export const MAX_FILAMENTS = 16;
/** For filaments no loaded spool gives a colour: distinct ones, Bambu green first. */
const COLORS = ["#00AE42", "#F55A74", "#2850E0", "#FFC72C", "#8E9089", "#9B59B6", "#FF6A13", "#000000"];

/**
 * The colour per filament: the one the project was designed with, else that of a loaded spool with the
 * same filament (each spool used once), else a distinct one. start_print picks AMS slots by it.
 */
export function filamentColors(
  ids: (string | undefined)[],
  spools: LoadedSpool[] = [],
  project: string[] = [],
): string[] {
  const free = [...spools].sort((a, b) => Number(b.active) - Number(a.active));
  const fallback = [...COLORS];
  return ids.map((id, i) => {
    if (/^#[0-9a-f]{6}/i.test(project[i] ?? "")) return project[i]!.slice(0, 7);
    const at = id ? free.findIndex((s) => s.filamentId === id && s.color) : -1;
    if (at >= 0) return free.splice(at, 1)[0]!.color!;
    return fallback.shift() ?? "#FFFFFF";
  });
}

/** The filament colours of a 3MF that Bambu Studio saved; empty for every other model. */
async function projectColors(file: string): Promise<string[]> {
  if (!/\.3mf$/i.test(file)) return [];
  try {
    const entries = await readArchive(file, (n) => n === PROJECT_SETTINGS);
    const settings = JSON.parse(new TextDecoder().decode(entries[PROJECT_SETTINGS]));
    return ([] as unknown[]).concat(settings.filament_colour ?? []).map(String);
  } catch {
    return []; // No project settings, or not a ZIP file: slicing reports the latter.
  }
}

const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );

/** "part-a1.gcode.3mf" → "part-a1-2.gcode.3mf" */
const numbered = (output: string, n: number) =>
  n < 2 ? output : output.replace(/\.gcode\.3mf$/i, (ext) => `-${n}${ext}`);

/**
 * Puts the result in its place without replacing a file: a given name that is taken is an error,
 * the default name gets a number.
 */
async function placeOutput(sliced: string, output: string, job: SliceJob): Promise<string> {
  if (job.overwrite) {
    await copyFile(sliced, output);
    return output;
  }
  for (let n = 1; n < 1000; n++) {
    const target = numbered(output, n);
    try {
      await copyFile(sliced, target, constants.COPYFILE_EXCL);
      return target;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      if (job.output) throw taken(output);
    }
  }
  throw taken(output);
}

const taken = (output: string) =>
  new UserError(
    `${output} exists already. Choose another \`output\`, or pass overwrite: true to replace it.`,
  );

export async function slice(job: SliceJob, deps: SliceDeps): Promise<SliceSummary> {
  const { presets: lib } = deps;
  const files = [{ file: job.file, filament: job.fileFilament }, ...(job.moreFiles ?? [])];
  for (const { file } of files) await checkModelFile(file);
  if (files.length > 1 && files.some(({ file }) => /\.3mf$/i.test(file)))
    throw new UserError(
      "more_files combines STL, STEP and OBJ models. A 3MF is a plate of its own: slice it alone.",
    );
  const output = path.resolve(job.output ?? defaultOutput(job.file, job.printerName));
  if (!/\.gcode\.3mf$/i.test(output)) throw new UserError('The output file has to end in ".gcode.3mf".');
  if (job.output && !job.overwrite && (await exists(output))) throw taken(output);

  const machineName = lib.machinePreset(job.model, job.nozzle);
  const machine = lib.flatten(machineName);
  const processName = lib.processPreset(job.process, machineName, machine);
  const wantedFilaments = job.filaments?.length ? job.filaments : [undefined];
  if (wantedFilaments.length > MAX_FILAMENTS)
    throw new UserError(`At most ${MAX_FILAMENTS} filaments per print.`);
  const filaments = wantedFilaments.map((wanted) =>
    lib.filamentPreset(wanted, job.loadedFilamentId, machineName, machine),
  );
  const filament = filaments[0]!;
  for (const { file, filament: number } of files) {
    if (number !== undefined && number > filaments.length)
      throw new UserError(
        `${path.basename(file)} asks for filament ${number}, but only ${filaments.length} ${filaments.length === 1 ? "is" : "are"} given.`,
      );
  }

  const machineConfig = lib.forCommandLine(machine, machineName);
  machineConfig.printer_settings_id = machineName;
  // Bambu Studio's window copies this from the default; the command line needs it spelled out.
  machineConfig.nozzle_volume_type ??= machine.default_nozzle_volume_type ?? ["Standard"];

  const processFlat = lib.flatten(processName);
  const processConfig = lib.forCommandLine(processFlat, processName);
  processConfig.print_settings_id = processName;
  // Without a plate type the command line slices for the Cool Plate, whose bed temperature is far
  // too low for the plates these printers ship with.
  const modelInfo = (lib.get(String(machine.printer_model ?? ""))?.data ?? {}) as Record<string, unknown>;
  const plate = job.plate ?? String(modelInfo.default_bed_type ?? "Textured PEI Plate");
  if (!(PLATES as readonly string[]).includes(plate))
    throw new UserError(`Unknown plate "${plate}". Use one of: ${PLATES.join(", ")}.`);
  const unsupported = String(modelInfo.not_support_bed_type ?? "")
    .split(";")
    .map((name) => name.trim());
  if (unsupported.includes(plate)) {
    throw new UserError(
      `The ${String(machine.printer_model)} does not take the ${plate}. Use one of: ${PLATES.filter((name) => !unsupported.includes(name)).join(", ")}.`,
    );
  }
  processConfig.curr_bed_type = plate;

  const filamentFlats = filaments.map((f) => lib.flatten(f.name));
  const colors = filamentColors(
    filamentFlats.map((flat) => (typeof flat.filament_id === "string" ? flat.filament_id : undefined)),
    job.spools,
    await projectColors(job.file),
  );
  const filamentConfigs = filaments.map((f, i) => {
    const config = lib.forCommandLine(filamentFlats[i]!, f.name);
    config.filament_settings_id = [f.name];
    // No preset sets a colour; Bambu Studio's window takes it from the spool.
    config.filament_colour ??= [colors[i]!];
    return config;
  });

  // Presets list only what differs from Bambu Studio's built-in defaults, so a key missing from
  // them can still be a real setting. Whether the slicer knew a key is checked after slicing,
  // against the settings it wrote into the result.
  const changed: Record<string, string> = {};
  const expected: { key: string; wanted: string; filament: number }[] = [];
  const changedKeys = { process: [] as string[], filament: [] as string[] };
  for (const [key, value] of Object.entries(job.settings ?? {})) {
    if (METADATA_KEYS.has(key) || /_settings_id$|^compatible_|^curr_bed_type$/.test(key)) {
      throw new UserError(`"${key}" cannot be changed as a setting.`);
    }
    if (filamentFlats.some((flat) => key in flat) && !(key in processFlat)) {
      const values = Array.isArray(value) ? value : [value];
      if (values.length !== filaments.length)
        throw new UserError(
          `"${key}" is a filament setting and needs one value per filament: a list of ${filaments.length}, e.g. [${filaments.map(() => settingText(values[0] ?? "")).join(", ")}]. One value for all could be wrong for another material.`,
        );
      filamentConfigs.forEach((config, i) => {
        config[key] = settingValue(values[i]!, filamentFlats[i]![key]);
      });
      changedKeys.filament.push(key);
      changed[key] = values.map(settingText).join(", ");
      expected.push(...values.map((v, i) => ({ key, wanted: settingText(v), filament: i })));
      continue;
    } else if (key in machine && !(key in processFlat)) {
      throw new UserError(
        `"${key}" is a printer setting. Only process and filament settings can be changed.`,
      );
    } else if (Array.isArray(value)) {
      throw new UserError(`"${key}" is not a filament setting; it takes one value, not a list.`);
    } else {
      processConfig[key] = settingValue(value, processFlat[key]);
      changedKeys.process.push(key);
    }
    changed[key] = settingText(value);
    expected.push({ key, wanted: changed[key], filament: 0 });
  }

  await mkdir(path.dirname(output), { recursive: true });

  const work = await mkdtemp(path.join(os.tmpdir(), "bambulab-mcp-v2-slice-"));
  try {
    const write = async (name: string, config: unknown) => {
      const file = path.join(work, name);
      await writeFile(file, JSON.stringify(config, null, 2));
      return file;
    };
    const filamentFiles: string[] = [];
    for (const [i, config] of filamentConfigs.entries())
      filamentFiles.push(await write(`filament_${i + 1}.json`, config));
    // One filament per input file. A 3MF brings its own assignment, unless the caller names one.
    const assign = files.some((f) => f.filament !== undefined);
    const args = [
      "--datadir",
      path.join(work, "data"),
      "--load-settings",
      `${await write("machine.json", machineConfig)};${await write("process.json", processConfig)}`,
      "--load-filaments",
      filamentFiles.join(";"),
      ...(assign ? ["--load-filament-ids", files.map((f) => f.filament ?? 1).join(",")] : []),
      "--arrange",
      "1",
      "--orient",
      job.autoOrient ? "1" : "0",
      "--ensure-on-bed",
      ...(job.assemble ? ["--assemble"] : []),
      "--slice",
      "0",
      "--outputdir",
      work,
      "--export-3mf",
      "sliced.gcode.3mf",
      ...files.map((f) => f.file),
    ];
    // The command line drops a result.json into its working folder, so it runs in the temporary one.
    const run = await (deps.run ?? runStudio)(deps.bin, args, {
      cwd: work,
      timeoutMs: deps.timeoutMs,
      signal: deps.signal,
    });
    if (run.timedOut) {
      throw new UserError(
        `Slicing took longer than ${Math.round(deps.timeoutMs / 60000)} min and was stopped (BAMBU_SLICE_TIMEOUT_MS sets the limit).`,
      );
    }
    const log = `${run.stdout}\n${run.stderr}`;

    let result: { return_code?: number; error_string?: string } = {};
    try {
      result = JSON.parse(await readFile(path.join(work, "result.json"), "utf8"));
    } catch {
      // The command line writes result.json only when it got far enough.
    }
    const sliced = path.join(work, "sliced.gcode.3mf");
    if (run.code !== 0 || Number(result.return_code ?? 0) !== 0 || !existsSync(sliced)) {
      const code = Number(result.return_code ?? 0) || run.code;
      const detail =
        result.error_string && result.error_string !== "Success." ? result.error_string : exitReason(code);
      const lastLines = log
        .split("\n")
        .filter((line) => /error|fail/i.test(line))
        .slice(-3)
        .join(" | ");
      throw new UserError(
        `Bambu Studio could not slice the model for ${machineName}: ${detail ?? `exit code ${code}`}.${lastLines ? ` Log: ${lastLines.slice(0, 600)}` : ""}`,
      );
    }

    const entries = await readArchive(sliced, (n) =>
      [PROJECT_SETTINGS, MODEL_SETTINGS, SLICE_INFO].includes(n),
    );
    const decoder = new TextDecoder();
    const entryText = (name: string) => (entries[name] ? decoder.decode(entries[name]) : "");
    let used: Record<string, unknown>;
    try {
      used = JSON.parse(entryText(PROJECT_SETTINGS));
    } catch {
      throw new UserError("The sliced file holds no readable settings, so they could not be checked.");
    }
    const notes: string[] = [];
    // A project can bring more filaments than were given; those keep what the command line wrote.
    const names = ([] as unknown[]).concat(used.filament_settings_id ?? filaments.map((f) => f.name));
    for (const { key, wanted, filament: number } of expected) {
      if (!(key in used)) {
        const similar = Object.keys(used)
          .filter((k) => k.includes(key) || key.includes(k))
          .slice(0, 8);
        throw new UserError(
          `Bambu Studio knows no setting "${key}".${similar.length > 0 ? ` Similar: ${similar.join(", ")}.` : ""}`,
        );
      }
      // Some settings come once per filament, on printers with several nozzles once per nozzle type too.
      const values = ([] as unknown[]).concat(used[key]);
      const value = values[number * Math.max(1, Math.floor(values.length / names.length))];
      if (!sameSetting(value, wanted))
        notes.push(
          `${key}${number ? ` of filament ${number + 1}` : ""}: asked for ${wanted}, Bambu Studio used ${value}.`,
        );
    }

    // Bambu Studio's window opens the file as a project and trusts only the settings listed in
    // different_settings_to_system; it resets every other one to the system preset. The command
    // line leaves that list empty, so brim, speeds or infill were lost as soon as the window sliced
    // again. One entry each for the process, every filament and the printer.
    const list = (keys: string[]) =>
      [...new Set(keys)]
        .filter((key) => key in used)
        .sort()
        .join(";");
    const parent = (name: string) => (lib.systemName(name) === name ? "" : lib.systemName(name));
    const written = (key: string, i: number) => {
      const value = ([] as unknown[]).concat(used[key] ?? [])[i];
      return typeof value === "string" ? value : "";
    };
    const already = (i: number) => written("different_settings_to_system", i).split(";").filter(Boolean);
    used.inherits_group = [
      parent(processName),
      ...names.map((_, i) => (filaments[i] ? parent(filaments[i].name) : written("inherits_group", i + 1))),
      "",
    ];
    used.different_settings_to_system = [
      list([...already(0), ...changedKeys.process, ...lib.userChanges(processName)]),
      ...names.map((_, i) =>
        list([
          ...already(i + 1),
          ...(filaments[i] ? [...changedKeys.filament, ...lib.userChanges(filaments[i].name)] : []),
        ]),
      ),
      "",
    ];
    await patchArchive(
      sliced,
      {
        [PROJECT_SETTINGS]: JSON.stringify(used, null, 4),
        [MODEL_SETTINGS]: withPlateType(entryText(MODEL_SETTINGS), plate),
      },
      sliced,
    );
    const placed = await placeOutput(sliced, output, job);

    const info = entryText(SLICE_INFO);
    const summary: SliceSummary = {
      output: placed,
      printer: machineName,
      process: processName,
      filament: filament.name,
      filament_source: filament.source,
      ...(filaments.length > 1 ? { filaments: filaments.map((f) => f.name) } : {}),
      plate,
    };
    if (Object.keys(changed).length > 0) summary.changed_settings = changed;
    const seconds = Number(xmlAttribute(info, "prediction"));
    const time = printDuration(seconds);
    if (time) {
      summary.print_time = time;
      summary.print_seconds = Math.round(seconds);
    }
    const weight = Number(xmlAttribute(info, "weight"));
    if (weight > 0) summary.filament_g = weight;
    // The first plate, like time and weight; every filament of it.
    const plateInfo = /<plate>[\s\S]*?<\/plate>/.exec(info)?.[0] ?? "";
    const metres = [...plateInfo.matchAll(/<filament [^>]*used_m="([^"]*)"/g)].reduce(
      (sum, m) => sum + (Number(m[1]) || 0),
      0,
    );
    if (metres > 0) summary.filament_m = Math.round(metres * 100) / 100;
    // The timelapse note comes with every slice for these printers, also with timelapse off.
    const warnings = [...new Set([...info.matchAll(/<warning msg="([^"]*)"/g)].map((m) => m[1]!))].filter(
      (message) => message !== "not_support_traditional_timelapse",
    );
    const hardness = job.nozzleType ? NOZZLE_HRC[job.nozzleType] : undefined;
    for (const [i, f] of filaments.entries()) {
      const needed = Number(first(filamentFlats[i]!.required_nozzle_HRC));
      if (!hardness || !(needed > hardness)) continue;
      warnings.push(
        `${f.name} wears a ${job.nozzleType!.replaceAll("_", " ")} nozzle; it is made for a hardened one.`,
      );
    }
    if (warnings.length > 0) summary.warnings = warnings;
    if (notes.length > 0) summary.notes = notes;
    return summary;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export type { Plate };
