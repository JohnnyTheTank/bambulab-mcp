/**
 * Slices a model with the Bambu Studio command line for one of the configured printers.
 *
 * Bambu Studio's bundled presets inherit from each other, and its command line does
 * not resolve that: a preset passed as it is gives a partial config. So the machine,
 * process and filament presets are merged with their parents here and written to
 * temporary files for the command line.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

const STUDIO_APP = process.env.BAMBU_STUDIO_APP || "/Applications/BambuStudio.app";
const STUDIO_BIN = join(STUDIO_APP, "Contents", "MacOS", "BambuStudio");
const SYSTEM_PRESETS = join(STUDIO_APP, "Contents", "Resources", "profiles", "BBL");
const USER_PRESETS = join(homedir(), "Library", "Application Support", "BambuStudio", "user");

const MODEL_EXTENSIONS = new Set([".stl", ".3mf", ".step", ".stp", ".obj"]);
export const PLATES = ["Textured PEI Plate", "High Temp Plate", "Cool Plate", "Engineering Plate", "Supertack Plate"];

/** Rockwell hardness of the nozzle types a printer reports, as Bambu Studio compares them with a filament's need. */
const NOZZLE_HRC = { stainless_steel: 20, hardened_steel: 55, tungsten_carbide: 85 };

/** What the command line's exit codes mean (libslic3r/Utils.hpp); the process exits with the low byte. */
const EXIT_REASONS = {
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

// ---------------------------------------------------------------- presets

let presetIndex = null;

function jsonFiles(dir) {
  try {
    return readdirSync(dir).filter((file) => file.endsWith(".json")).map((file) => join(dir, file));
  } catch {
    return [];
  }
}

/** Every preset by name: Bambu Studio's own, then the user's saved process and filament presets. */
function presets() {
  if (presetIndex) return presetIndex;
  if (!existsSync(SYSTEM_PRESETS)) {
    throw new Error(`Bambu Studio's presets were not found at ${SYSTEM_PRESETS}. Install Bambu Studio or set BAMBU_STUDIO_APP.`);
  }
  const index = new Map();
  const add = (file, kind, user) => {
    let data;
    try {
      data = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return;
    }
    // Saved user presets carry no "type", so the folder says what a preset is.
    if (data && typeof data.name === "string" && !index.has(data.name)) index.set(data.name, { data, kind: data.type ?? kind, user });
  };
  for (const kind of ["machine", "process", "filament"]) {
    for (const file of jsonFiles(join(SYSTEM_PRESETS, kind))) add(file, kind, false);
  }
  let accounts = [];
  try {
    accounts = readdirSync(USER_PRESETS);
  } catch {
    // No user presets.
  }
  for (const account of accounts) {
    for (const kind of ["process", "filament"]) {
      for (const file of jsonFiles(join(USER_PRESETS, account, kind))) add(file, kind, true);
    }
  }
  presetIndex = index;
  return index;
}

const METADATA_KEYS = new Set(["name", "type", "from", "instantiation", "inherits", "include", "setting_id"]);

/** A preset merged with everything it inherits and includes; the preset's own values win. */
function flatten(name, seen = new Set()) {
  const entry = presets().get(name);
  if (!entry) throw new Error(`Bambu Studio has no preset named "${name}".`);
  if (seen.has(name)) throw new Error(`Preset "${name}" inherits from itself.`);
  seen.add(name);
  const { data } = entry;
  const merged = data.inherits ? flatten(data.inherits, seen) : {};
  // Included templates carry the printer's own start, end and filament change G-code.
  for (const included of [].concat(data.include ?? [])) {
    for (const [key, value] of Object.entries(flatten(included, seen))) {
      if (!METADATA_KEYS.has(key)) merged[key] = value;
    }
  }
  Object.assign(merged, data);
  delete merged.include;
  seen.delete(name);
  return merged;
}

/** The preset that ships with Bambu Studio at the root of a user preset's chain. */
function systemName(name) {
  let entry = presets().get(name);
  let current = name;
  while (entry?.user && entry.data.inherits) {
    current = entry.data.inherits;
    entry = presets().get(current);
  }
  return current;
}

/** Presets of one kind that can be chosen and fit the machine. */
function choices(kind, machineName) {
  const names = [];
  for (const [name, { data, kind: presetKind }] of presets()) {
    if (presetKind !== kind || data.instantiation === "false") continue;
    let compatible;
    try {
      compatible = flatten(name).compatible_printers;
    } catch {
      continue;
    }
    if (Array.isArray(compatible) && compatible.includes(machineName)) names.push(name);
  }
  return names.sort();
}

function machinePreset(model, nozzle) {
  const diameter = Number(nozzle);
  if (!Number.isFinite(diameter)) throw new Error(`The nozzle diameter "${nozzle}" is not a number.`);
  const name = `Bambu Lab ${model} ${diameter.toFixed(1)} nozzle`;
  if (!presets().has(name)) {
    const known = [...presets().keys()].filter((n) => n.startsWith(`Bambu Lab ${model} `) && /^\d\.\d nozzle$/.test(n.slice(`Bambu Lab ${model} `.length)));
    throw new Error(
      known.length > 0
        ? `Bambu Studio has no machine preset "${name}". For this model it has: ${known.join(", ")}.`
        : `Bambu Studio has no machine presets for the model "${model}". Set "model" in the printer list to the name Bambu Studio uses, for example "A1" or "A1 mini".`,
    );
  }
  return name;
}

/** A process preset by its name, or by layer height ("0.16"), where the general-purpose preset wins among several. */
function processPreset(wanted, machineName, machine) {
  const available = choices("process", machineName);
  if (!wanted) {
    if (available.includes(machine.default_print_profile)) return machine.default_print_profile;
    throw new Error(`The machine preset names no usable default process. Choose one of: ${available.join(", ")}.`);
  }
  if (available.includes(wanted)) return wanted;
  const height = Number(String(wanted).replace(/\s*mm$/i, ""));
  if (Number.isFinite(height) && height > 0) {
    const prefix = `${height.toFixed(2)}mm `;
    const matching = available.filter((name) => name.startsWith(prefix) && !presets().get(name).user);
    const chosen = matching.find((name) => !/High Quality|Strength/.test(name)) ?? matching[0];
    if (chosen) return chosen;
  }
  throw new Error(`No process preset "${wanted}" for ${machineName}. Available: ${available.join(", ")}.`);
}

/**
 * A filament preset by its name, by its name without the printer part ("Bambu PETG HF"),
 * by material ("PETG" means "Generic PETG"), or by the id the printer reports for a loaded spool.
 */
function filamentPreset(wanted, loadedId, machineName, machine) {
  const available = choices("filament", machineName);
  const byPrefix = (prefix) => available.find((name) => name.startsWith(`${prefix} @`));
  if (wanted) {
    const chosen = available.includes(wanted) ? wanted : byPrefix(wanted) ?? byPrefix(`Generic ${wanted}`) ?? byPrefix(`Bambu ${wanted}`);
    if (chosen) return { name: chosen, source: "requested" };
    const families = [...new Set(available.map((name) => name.split(" @")[0]))];
    throw new Error(`No filament preset "${wanted}" for ${machineName}. Available: ${families.join(", ")}.`);
  }
  if (loadedId) {
    const chosen = available.find((name) => !presets().get(name).user && flatten(name).filament_id === loadedId);
    if (chosen) return { name: chosen, source: "loaded in the printer" };
  }
  const fallback = [].concat(machine.default_filament_profile ?? [])[0];
  if (available.includes(fallback)) return { name: fallback, source: "the printer preset's default" };
  throw new Error(`Choose a filament. Available for ${machineName}: ${[...new Set(available.map((n) => n.split(" @")[0]))].join(", ")}.`);
}

/** Marks a merged preset the way the command line expects a loaded settings file. */
function forCommandLine(flat, name) {
  const out = { ...flat };
  // With from "User" the command line takes "inherits" as the system preset's name
  // and checks the other presets' compatible_printers against it.
  out.from = "User";
  out.inherits = systemName(name);
  out.name = name;
  delete out.instantiation;
  delete out.setting_id;
  delete out.is_custom_defined;
  return out;
}

const settingText = (value) => (typeof value === "boolean" ? (value ? "1" : "0") : String(value));

/** Presets hold some settings once per filament or extruder; a changed value takes the same shape. */
const settingValue = (value, current) => (Array.isArray(current) ? current.map(() => settingText(value)) : settingText(value));

function sameSetting(used, wanted) {
  const [a, b] = [String(used).trim(), String(wanted).trim()];
  if (a === b) return true;
  const [x, y] = [Number(a.replace(/%$/, "")), Number(b.replace(/%$/, ""))];
  return a.endsWith("%") === b.endsWith("%") && Number.isFinite(x) && x === y;
}

// ---------------------------------------------------------------- slicing

function readFromArchive(file, entry) {
  return run("/usr/bin/unzip", ["-p", file, entry], { maxBuffer: 16 * 1024 * 1024 }).then(
    ({ stdout }) => stdout,
    () => "",
  );
}

const PROJECT_SETTINGS = "Metadata/project_settings.config";
const MODEL_SETTINGS = "Metadata/model_settings.config";

/** Settings in which a user preset differs from the system preset it is based on. */
function userChanges(name) {
  const parent = systemName(name);
  if (parent === name) return [];
  const [own, base] = [flatten(name), flatten(parent)];
  return Object.keys(own).filter(
    (key) => !METADATA_KEYS.has(key) && !/_settings_id$|^compatible_|^(version|is_custom_defined)$/.test(key) && String(own[key]) !== String(base[key]),
  );
}

/**
 * Completes the sliced file so that Bambu Studio's window keeps its settings.
 *
 * The window opens the file as a project and trusts only the settings listed in
 * different_settings_to_system; it resets every other one to the system preset. The
 * command line leaves that list empty, so brim, speeds or infill were lost as soon as the
 * window sliced again. The plate type is written to the plate, because the window
 * otherwise takes the one it used last with the printer.
 */
async function keepSettingsInStudio(archive, work, settings, { presetNames, changedKeys, plate }) {
  const list = (keys) => [...new Set(keys)].filter((key) => key in settings).sort().join(";");
  const [processName, filamentName] = presetNames;
  const parent = (name) => (systemName(name) === name ? "" : systemName(name));
  // One entry each for the process, the filament and the printer.
  settings.different_settings_to_system = [
    list([...changedKeys.process, ...userChanges(processName)]),
    list([...changedKeys.filament, ...userChanges(filamentName)]),
    "",
  ];
  settings.inherits_group = [parent(processName), parent(filamentName), ""];

  const model = await readFromArchive(archive, MODEL_SETTINGS);
  const withPlate = /key="bed_type"/.test(model)
    ? model
    : model.replace(/^(\s*)<metadata key="plater_name"[^>]*>/m, `$&$1<metadata key="bed_type" value="${plate}"/>`);
  if (!withPlate.includes('key="bed_type"')) throw new Error("The sliced file has no plate to write the plate type to.");

  mkdirSync(join(work, "Metadata"), { recursive: true });
  writeFileSync(join(work, PROJECT_SETTINGS), JSON.stringify(settings, null, 4));
  writeFileSync(join(work, MODEL_SETTINGS), withPlate);
  await run("/usr/bin/zip", ["-q", "-X", archive, PROJECT_SETTINGS, MODEL_SETTINGS], { cwd: work });
}

const attribute = (xml, key) => new RegExp(`<metadata key="${key}" value="([^"]*)"`).exec(xml)?.[1];

function duration(seconds) {
  const total = Math.round(Number(seconds));
  if (!Number.isFinite(total) || total <= 0) return undefined;
  const hours = Math.floor(total / 3600);
  const minutes = Math.round((total % 3600) / 60);
  return hours > 0 ? `${hours} h ${minutes} min` : `${minutes} min`;
}

/**
 * @param {object} job
 * @param {string} job.printerName   the name in the printer list, used in the output file's name
 * @param {string} job.model         Bambu Studio's model name, for example "A1 mini"
 * @param {number|string} job.nozzle nozzle diameter in mm
 * @param {string} [job.nozzleType]  for example "hardened_steel"; only used to warn about abrasive filament
 * @param {string} job.file          the model to slice
 * @param {string} [job.process]     process preset or layer height
 * @param {string} [job.filament]    filament preset, family or material
 * @param {string} [job.loadedFilamentId] the id the printer reports for its loaded spool
 * @param {string} [job.plate]       plate type; without it the model's default plate
 * @param {object} [job.settings]    process or filament settings to change
 * @param {boolean} [job.autoOrient] let the slicer turn the model
 * @param {string} [job.output]      where to write the sliced file
 */
export async function slice(job) {
  if (!existsSync(STUDIO_BIN)) {
    throw new Error(`Bambu Studio was not found at ${STUDIO_APP}. Install it or set BAMBU_STUDIO_APP.`);
  }
  if (!isAbsolute(job.file)) throw new Error("Give the model as an absolute path.");
  if (!existsSync(job.file) || !statSync(job.file).isFile()) throw new Error(`There is no file at ${job.file}.`);
  const extension = extname(job.file).toLowerCase();
  if (!MODEL_EXTENSIONS.has(extension)) {
    throw new Error(`Cannot slice a ${extension || "file without extension"}. Supported: ${[...MODEL_EXTENSIONS].join(", ")}.`);
  }
  if (/\.gcode\.3mf$/i.test(job.file)) throw new Error("This file is already sliced. Give the model it was sliced from.");

  const machineName = machinePreset(job.model, job.nozzle);
  const machine = flatten(machineName);
  const processName = processPreset(job.process, machineName, machine);
  const filament = filamentPreset(job.filament, job.loadedFilamentId, machineName, machine);

  const machineConfig = forCommandLine(machine, machineName);
  machineConfig.printer_settings_id = machineName;
  // Bambu Studio's window copies this from the default; the command line needs it spelled out.
  machineConfig.nozzle_volume_type ??= machine.default_nozzle_volume_type ?? ["Standard"];

  const processFlat = flatten(processName);
  const processConfig = forCommandLine(processFlat, processName);
  processConfig.print_settings_id = processName;
  // Without a plate type the command line slices for the Cool Plate, whose bed
  // temperature is far too low for the plates these printers ship with.
  const modelInfo = presets().get(machine.printer_model)?.data ?? {};
  const plate = job.plate ?? modelInfo.default_bed_type;
  if (!PLATES.includes(plate)) throw new Error(`Unknown plate "${plate}". Use one of: ${PLATES.join(", ")}.`);
  const unsupported = String(modelInfo.not_support_bed_type ?? "").split(";").map((name) => name.trim());
  if (unsupported.includes(plate)) {
    throw new Error(`The ${machine.printer_model} does not take the ${plate}. Use one of: ${PLATES.filter((name) => !unsupported.includes(name)).join(", ")}.`);
  }
  processConfig.curr_bed_type = plate;

  const filamentFlat = flatten(filament.name);
  const filamentConfig = forCommandLine(filamentFlat, filament.name);
  filamentConfig.filament_settings_id = [filament.name];
  // No preset sets a colour; Bambu Studio's window takes it from the spool.
  filamentConfig.filament_colour ??= ["#00AE42"];

  // Presets list only what differs from Bambu Studio's built-in defaults, so a key
  // missing from them can still be a real setting. Whether the slicer knew a key is
  // checked after slicing, against the settings it wrote into the result.
  const changed = {};
  const changedKeys = { process: [], filament: [] };
  for (const [key, value] of Object.entries(job.settings ?? {})) {
    if (METADATA_KEYS.has(key) || /_settings_id$|^compatible_|^curr_bed_type$/.test(key)) {
      throw new Error(`"${key}" cannot be changed as a setting.`);
    }
    if (key in filamentFlat && !(key in processFlat)) {
      filamentConfig[key] = settingValue(value, filamentFlat[key]);
      changedKeys.filament.push(key);
    } else if (key in machine && !(key in processFlat)) {
      throw new Error(`"${key}" is a printer setting. Only process and filament settings can be changed.`);
    } else {
      processConfig[key] = settingValue(value, processFlat[key]);
      changedKeys.process.push(key);
    }
    changed[key] = settingText(value);
  }

  const output = resolve(
    job.output ?? join(dirname(job.file), `${basename(job.file, extname(job.file))}-${job.printerName}.gcode.3mf`),
  );
  if (!/\.gcode\.3mf$/i.test(output)) throw new Error('The output file has to end in ".gcode.3mf".');
  mkdirSync(dirname(output), { recursive: true });

  const work = mkdtempSync(join(tmpdir(), "bambu-slice-"));
  try {
    const write = (name, config) => {
      const path = join(work, name);
      writeFileSync(path, JSON.stringify(config, null, 2));
      return path;
    };
    const args = [
      "--datadir", join(work, "data"),
      "--load-settings", `${write("machine.json", machineConfig)};${write("process.json", processConfig)}`,
      "--load-filaments", write("filament.json", filamentConfig),
      "--arrange", "1",
      "--orient", job.autoOrient ? "1" : "0",
      "--ensure-on-bed",
      "--slice", "0",
      "--outputdir", work,
      "--export-3mf", "sliced.gcode.3mf",
      job.file,
    ];
    let exitCode = 0;
    let log = "";
    try {
      // The command line drops a result.json into its working folder, so it runs in the temporary one.
      const { stdout, stderr } = await run(STUDIO_BIN, args, { cwd: work, timeout: 15 * 60 * 1000, maxBuffer: 64 * 1024 * 1024 });
      log = `${stdout}\n${stderr}`;
    } catch (error) {
      if (error.killed) throw new Error("Slicing took longer than 15 minutes and was stopped.");
      exitCode = typeof error.code === "number" ? error.code : -1;
      log = `${error.stdout ?? ""}\n${error.stderr ?? ""}`;
    }

    let result = {};
    try {
      result = JSON.parse(readFileSync(join(work, "result.json"), "utf8"));
    } catch {
      // The command line writes result.json only when it got far enough.
    }
    const sliced = join(work, "sliced.gcode.3mf");
    if (exitCode !== 0 || Number(result.return_code ?? 0) !== 0 || !existsSync(sliced)) {
      const code = Number(result.return_code ?? 0) || exitCode;
      const reason = Object.entries(EXIT_REASONS).find(([value]) => Number(value) === code || (Number(value) & 0xff) === code)?.[1];
      const detail = result.error_string && result.error_string !== "Success." ? result.error_string : reason;
      const lastLines = log.split("\n").filter((line) => /error|fail/i.test(line)).slice(-3).join(" | ");
      throw new Error(
        `Bambu Studio could not slice the model for ${machineName}: ${detail ?? `exit code ${code}`}.` +
          (lastLines ? ` Log: ${lastLines.slice(0, 600)}` : ""),
      );
    }

    const notes = [];
    let used;
    try {
      used = JSON.parse(await readFromArchive(sliced, PROJECT_SETTINGS));
    } catch {
      throw new Error("The sliced file holds no readable settings, so they could not be checked.");
    }
    for (const [key, wanted] of Object.entries(changed)) {
      if (!(key in used)) {
        const similar = Object.keys(used).filter((k) => k.includes(key) || key.includes(k)).slice(0, 8);
        throw new Error(`Bambu Studio knows no setting "${key}".${similar.length > 0 ? ` Similar: ${similar.join(", ")}.` : ""}`);
      }
      const value = [].concat(used[key])[0];
      if (!sameSetting(value, wanted)) notes.push(`${key}: asked for ${wanted}, Bambu Studio used ${value}.`);
    }
    await keepSettingsInStudio(sliced, work, used, { presetNames: [processName, filament.name], changedKeys, plate });

    const info = await readFromArchive(sliced, "Metadata/slice_info.config");
    writeFileSync(output, readFileSync(sliced));

    const summary = {
      output,
      printer: machineName,
      process: processName,
      filament: `${filament.name} (${filament.source})`,
      plate,
    };
    if (Object.keys(changed).length > 0) summary.changed_settings = changed;
    const time = duration(attribute(info, "prediction"));
    if (time) summary.print_time = time;
    const weight = Number(attribute(info, "weight"));
    if (weight > 0) summary.filament_g = weight;
    const metres = /<filament [^>]*used_m="([^"]*)"/.exec(info)?.[1];
    if (Number(metres) > 0) summary.filament_m = Number(metres);
    // The timelapse note comes with every slice for these printers, also with timelapse off.
    const warnings = [...new Set([...info.matchAll(/<warning msg="([^"]*)"/g)].map((match) => match[1]))].filter(
      (message) => message !== "not_support_traditional_timelapse",
    );
    const hardness = NOZZLE_HRC[job.nozzleType];
    const needed = Number([].concat(filamentFlat.required_nozzle_HRC ?? [])[0]);
    if (hardness && needed > hardness) {
      warnings.push(`${filament.name} wears a ${job.nozzleType.replace("_", " ")} nozzle; it is made for a hardened one.`);
    }
    if (warnings.length > 0) summary.warnings = warnings;
    if (notes.length > 0) summary.notes = notes;
    return summary;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** The process and filament presets that fit a printer, for error messages and discovery. */
export function presetChoices(model, nozzle) {
  const machineName = machinePreset(model, nozzle);
  return {
    printer: machineName,
    processes: choices("process", machineName),
    filaments: [...new Set(choices("filament", machineName).map((name) => name.split(" @")[0]))],
  };
}
