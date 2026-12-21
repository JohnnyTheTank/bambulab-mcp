/**
 * Slices a model with the Bambu Studio command line for one of the configured printers.
 *
 * Bambu Studio's bundled presets inherit from each other, and its command line does not resolve
 * that: a preset passed as it is gives a partial config. So the machine, process and filament
 * presets are merged with their parents (src/studio/presets.ts) and written to temporary files for
 * the command line. The result is completed afterwards so Bambu Studio's window keeps its settings.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { UserError } from "../errors.js";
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
  /** Filament preset, family or material. */
  filament?: string;
  /** The id the printer reports for its loaded spool. */
  loadedFilamentId?: string;
  plate?: string;
  /** Process or filament settings to change. */
  settings?: Record<string, SettingValue>;
  autoOrient?: boolean;
  /** Where to write the sliced file; default next to the model. */
  output?: string;
}

export interface SliceSummary {
  output: string;
  printer: string;
  process: string;
  filament: string;
  filament_source: string;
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

export async function slice(job: SliceJob, deps: SliceDeps): Promise<SliceSummary> {
  const { presets: lib } = deps;
  await checkModelFile(job.file);

  const machineName = lib.machinePreset(job.model, job.nozzle);
  const machine = lib.flatten(machineName);
  const processName = lib.processPreset(job.process, machineName, machine);
  const filament = lib.filamentPreset(job.filament, job.loadedFilamentId, machineName, machine);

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

  const filamentFlat = lib.flatten(filament.name);
  const filamentConfig = lib.forCommandLine(filamentFlat, filament.name);
  filamentConfig.filament_settings_id = [filament.name];
  // No preset sets a colour; Bambu Studio's window takes it from the spool.
  filamentConfig.filament_colour ??= ["#00AE42"];

  // Presets list only what differs from Bambu Studio's built-in defaults, so a key missing from
  // them can still be a real setting. Whether the slicer knew a key is checked after slicing,
  // against the settings it wrote into the result.
  const changed: Record<string, string> = {};
  const changedKeys = { process: [] as string[], filament: [] as string[] };
  for (const [key, value] of Object.entries(job.settings ?? {})) {
    if (METADATA_KEYS.has(key) || /_settings_id$|^compatible_|^curr_bed_type$/.test(key)) {
      throw new UserError(`"${key}" cannot be changed as a setting.`);
    }
    if (key in filamentFlat && !(key in processFlat)) {
      filamentConfig[key] = settingValue(value, filamentFlat[key]);
      changedKeys.filament.push(key);
    } else if (key in machine && !(key in processFlat)) {
      throw new UserError(
        `"${key}" is a printer setting. Only process and filament settings can be changed.`,
      );
    } else {
      processConfig[key] = settingValue(value, processFlat[key]);
      changedKeys.process.push(key);
    }
    changed[key] = settingText(value);
  }

  const output = path.resolve(job.output ?? defaultOutput(job.file, job.printerName));
  if (!/\.gcode\.3mf$/i.test(output)) throw new UserError('The output file has to end in ".gcode.3mf".');
  await mkdir(path.dirname(output), { recursive: true });

  const work = await mkdtemp(path.join(os.tmpdir(), "bambulab-mcp-v2-slice-"));
  try {
    const write = async (name: string, config: unknown) => {
      const file = path.join(work, name);
      await writeFile(file, JSON.stringify(config, null, 2));
      return file;
    };
    const args = [
      "--datadir",
      path.join(work, "data"),
      "--load-settings",
      `${await write("machine.json", machineConfig)};${await write("process.json", processConfig)}`,
      "--load-filaments",
      await write("filament.json", filamentConfig),
      "--arrange",
      "1",
      "--orient",
      job.autoOrient ? "1" : "0",
      "--ensure-on-bed",
      "--slice",
      "0",
      "--outputdir",
      work,
      "--export-3mf",
      "sliced.gcode.3mf",
      job.file,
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
    for (const [key, wanted] of Object.entries(changed)) {
      if (!(key in used)) {
        const similar = Object.keys(used)
          .filter((k) => k.includes(key) || key.includes(k))
          .slice(0, 8);
        throw new UserError(
          `Bambu Studio knows no setting "${key}".${similar.length > 0 ? ` Similar: ${similar.join(", ")}.` : ""}`,
        );
      }
      const value = first(used[key]);
      if (!sameSetting(value, wanted)) notes.push(`${key}: asked for ${wanted}, Bambu Studio used ${value}.`);
    }

    // Bambu Studio's window opens the file as a project and trusts only the settings listed in
    // different_settings_to_system; it resets every other one to the system preset. The command
    // line leaves that list empty, so brim, speeds or infill were lost as soon as the window sliced
    // again. One entry each for the process, the filament and the printer.
    const list = (keys: string[]) =>
      [...new Set(keys)]
        .filter((key) => key in used)
        .sort()
        .join(";");
    const parent = (name: string) => (lib.systemName(name) === name ? "" : lib.systemName(name));
    used.different_settings_to_system = [
      list([...changedKeys.process, ...lib.userChanges(processName)]),
      list([...changedKeys.filament, ...lib.userChanges(filament.name)]),
      "",
    ];
    used.inherits_group = [parent(processName), parent(filament.name), ""];
    await patchArchive(
      sliced,
      {
        [PROJECT_SETTINGS]: JSON.stringify(used, null, 4),
        [MODEL_SETTINGS]: withPlateType(entryText(MODEL_SETTINGS), plate),
      },
      sliced,
    );
    await copyFile(sliced, output);

    const info = entryText(SLICE_INFO);
    const summary: SliceSummary = {
      output,
      printer: machineName,
      process: processName,
      filament: filament.name,
      filament_source: filament.source,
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
    const metres = Number(/<filament [^>]*used_m="([^"]*)"/.exec(info)?.[1]);
    if (metres > 0) summary.filament_m = metres;
    // The timelapse note comes with every slice for these printers, also with timelapse off.
    const warnings = [...new Set([...info.matchAll(/<warning msg="([^"]*)"/g)].map((m) => m[1]!))].filter(
      (message) => message !== "not_support_traditional_timelapse",
    );
    const hardness = job.nozzleType ? NOZZLE_HRC[job.nozzleType] : undefined;
    const needed = Number(first(filamentFlat.required_nozzle_HRC));
    if (hardness && needed > hardness) {
      warnings.push(
        `${filament.name} wears a ${job.nozzleType!.replaceAll("_", " ")} nozzle; it is made for a hardened one.`,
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
