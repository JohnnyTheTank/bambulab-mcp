/**
 * Bambu Studio's presets. The bundled ones inherit from each other, and the command line does not
 * resolve that: a preset passed as it is gives a partial config. So machine, process and filament
 * presets are merged with their parents here.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { UserError } from "../errors.js";

export type PresetKind = "machine" | "process" | "filament";
export type PresetData = Record<string, unknown> & {
  name: string;
  type?: string;
  inherits?: string;
  include?: string | string[];
  instantiation?: string;
};
interface Entry {
  data: PresetData;
  kind: string;
  user: boolean;
}

export const METADATA_KEYS = new Set([
  "name",
  "type",
  "from",
  "instantiation",
  "inherits",
  "include",
  "setting_id",
]);

function jsonFiles(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((file) => file.endsWith(".json"))
      .map((file) => path.join(dir, file));
  } catch {
    return [];
  }
}

function subfolders(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return []; // No user presets.
  }
}

/**
 * The files of the user's saved presets. `base` below the filament folder holds the filaments the
 * user created; the ones saved from a system filament are next to it.
 */
function userFiles(userDir: string): { file: string; kind: string }[] {
  return subfolders(userDir).flatMap((account) =>
    [
      ["process", "process"],
      ["filament", "filament"],
      ["filament", path.join("filament", "base")],
    ].flatMap(([kind, dir]) =>
      jsonFiles(path.join(userDir, account, dir!)).map((file) => ({ file, kind: kind! })),
    ),
  );
}

/** Changes when a user preset is added, removed or saved again. */
function signature(files: { file: string }[]): string {
  return files
    .map(({ file }) => {
      try {
        const { mtimeMs, size } = statSync(file);
        return `${file}|${mtimeMs}|${size}`;
      } catch {
        return file;
      }
    })
    .join("\n");
}

function readPreset(file: string, kind: string, user: boolean): Entry | undefined {
  try {
    const data = JSON.parse(readFileSync(file, "utf8")) as PresetData;
    // Saved user presets carry no "type", so the folder says what a preset is.
    return data && typeof data.name === "string" ? { data, kind: data.type ?? kind, user } : undefined;
  } catch {
    return undefined;
  }
}

export class PresetLibrary {
  private index: Map<string, Entry> | undefined;
  private flatCache = new Map<string, Record<string, unknown>>();
  private userSignature = "";

  constructor(
    readonly systemDir: string,
    readonly userDir: string,
  ) {}

  /**
   * This library, or a new one when the user saved, changed or deleted a preset since it was read.
   * Bambu Studio's own presets are taken over: reading them again takes long, and they change only
   * with an update of Bambu Studio.
   */
  current(): PresetLibrary {
    if (!this.index || signature(userFiles(this.userDir)) === this.userSignature) return this;
    const next = new PresetLibrary(this.systemDir, this.userDir);
    const own = [...this.index].filter(([, entry]) => !entry.user);
    next.index = new Map(own);
    next.addUserPresets(next.index);
    for (const [name] of own) {
      const flat = this.flatCache.get(name);
      if (flat) next.flatCache.set(name, flat);
    }
    return next;
  }

  private addUserPresets(index: Map<string, Entry>) {
    const files = userFiles(this.userDir);
    this.userSignature = signature(files);
    for (const { file, kind } of files) {
      const entry = readPreset(file, kind, true);
      if (entry && !index.has(entry.data.name)) index.set(entry.data.name, entry);
    }
  }

  /** Every preset by name: Bambu Studio's own, then the user's saved process and filament presets. */
  presets(): Map<string, Entry> {
    if (this.index) return this.index;
    const machineDir = path.join(this.systemDir, "machine");
    if (jsonFiles(machineDir).length === 0) {
      throw new UserError(
        `Bambu Studio's presets were not found at ${this.systemDir}. Reinstall Bambu Studio or set BAMBU_STUDIO_PATH.`,
      );
    }
    const index = new Map<string, Entry>();
    for (const kind of ["machine", "process", "filament"]) {
      for (const file of jsonFiles(path.join(this.systemDir, kind))) {
        const entry = readPreset(file, kind, false);
        if (entry && !index.has(entry.data.name)) index.set(entry.data.name, entry);
      }
    }
    this.addUserPresets(index);
    this.index = index;
    return index;
  }

  has(name: string): boolean {
    return this.presets().has(name);
  }

  get(name: string): Entry | undefined {
    return this.presets().get(name);
  }

  /** A preset merged with everything it inherits and includes; the preset's own values win. */
  flatten(name: string, seen = new Set<string>()): Record<string, unknown> {
    const cached = this.flatCache.get(name);
    if (cached && seen.size === 0) return structuredClone(cached);
    const entry = this.presets().get(name);
    if (!entry) throw new UserError(`Bambu Studio has no preset named "${name}".`);
    if (seen.has(name)) throw new UserError(`Preset "${name}" inherits from itself.`);
    seen.add(name);
    const { data } = entry;
    const merged: Record<string, unknown> = data.inherits ? this.flatten(data.inherits, seen) : {};
    // Included templates carry the printer's own start, end and filament change G-code.
    for (const included of ([] as string[]).concat(data.include ?? [])) {
      for (const [key, value] of Object.entries(this.flatten(included, seen))) {
        if (!METADATA_KEYS.has(key)) merged[key] = value;
      }
    }
    Object.assign(merged, structuredClone(data));
    delete merged.include;
    seen.delete(name);
    if (seen.size === 0) this.flatCache.set(name, structuredClone(merged));
    return merged;
  }

  /** The preset that ships with Bambu Studio at the root of a user preset's chain. */
  systemName(name: string): string {
    let entry = this.presets().get(name);
    let current = name;
    while (entry?.user && entry.data.inherits) {
      current = entry.data.inherits;
      entry = this.presets().get(current);
    }
    return current;
  }

  isUser(name: string): boolean {
    return this.presets().get(name)?.user ?? false;
  }

  /** Presets of one kind that can be chosen and fit the machine. */
  choices(kind: PresetKind, machineName: string): string[] {
    const names: string[] = [];
    for (const [name, { data, kind: presetKind }] of this.presets()) {
      if (presetKind !== kind || data.instantiation === "false") continue;
      let compatible: unknown;
      try {
        compatible = this.flatten(name).compatible_printers;
      } catch {
        continue;
      }
      if (Array.isArray(compatible) && compatible.includes(machineName)) names.push(name);
    }
    return names.sort();
  }

  /** Models with machine presets, as Bambu Studio names them ("A1 mini", "X1 Carbon"). */
  models(): string[] {
    const models = new Set<string>();
    for (const [name, { kind }] of this.presets()) {
      const m = /^Bambu Lab (.+) \d\.\d nozzle$/.exec(name);
      if (kind === "machine" && m) models.add(m[1]!);
    }
    return [...models].sort();
  }

  machinePreset(model: string, nozzle: number | string): string {
    const diameter = Number(nozzle);
    if (!Number.isFinite(diameter)) throw new UserError(`The nozzle diameter "${nozzle}" is not a number.`);
    const name = `Bambu Lab ${model} ${diameter.toFixed(1)} nozzle`;
    if (!this.has(name)) {
      const prefix = `Bambu Lab ${model} `;
      const known = [...this.presets().keys()].filter(
        (n) => n.startsWith(prefix) && /^\d\.\d nozzle$/.test(n.slice(prefix.length)),
      );
      throw new UserError(
        known.length > 0
          ? `Bambu Studio has no machine preset "${name}". For this model it has: ${known.join(", ")}.`
          : `Bambu Studio has no machine presets for the model "${model}". Set "model" in the printer list to one of: ${this.models().join(", ")}.`,
      );
    }
    return name;
  }

  /** A process preset by its name, or by layer height ("0.16"), where the general-purpose preset wins among several. */
  processPreset(wanted: string | undefined, machineName: string, machine: Record<string, unknown>): string {
    const available = this.choices("process", machineName);
    if (!wanted) {
      const fallback = String(machine.default_print_profile ?? "");
      if (available.includes(fallback)) return fallback;
      throw new UserError(
        `The machine preset names no usable default process. Choose one of: ${available.join(", ")}.`,
      );
    }
    if (available.includes(wanted)) return wanted;
    const height = Number(String(wanted).replace(/\s*mm$/i, ""));
    if (Number.isFinite(height) && height > 0) {
      const prefix = `${height.toFixed(2)}mm `;
      const matching = available.filter((name) => name.startsWith(prefix) && !this.isUser(name));
      const chosen = matching.find((name) => !/High Quality|Strength/.test(name)) ?? matching[0];
      if (chosen) return chosen;
    }
    throw new UserError(
      `No process preset "${wanted}" for ${machineName}. Available: ${available.join(", ")}.`,
    );
  }

  /**
   * A filament preset by its name, by its name without the printer part ("Bambu PETG HF"), by
   * material ("PETG" means "Generic PETG"), or by the id the printer reports for a loaded spool.
   */
  filamentPreset(
    wanted: string | undefined,
    loadedId: string | undefined,
    machineName: string,
    machine: Record<string, unknown>,
  ): { name: string; source: string } {
    const available = this.choices("filament", machineName);
    const families = () => [...new Set(available.map((name) => name.split(" @")[0]))].join(", ");
    const byPrefix = (prefix: string) => available.find((name) => name.startsWith(`${prefix} @`));
    if (wanted) {
      const chosen = available.includes(wanted)
        ? wanted
        : (byPrefix(wanted) ?? byPrefix(`Generic ${wanted}`) ?? byPrefix(`Bambu ${wanted}`));
      if (chosen) return { name: chosen, source: "requested" };
      throw new UserError(`No filament preset "${wanted}" for ${machineName}. Available: ${families()}.`);
    }
    if (loadedId) {
      const chosen = available.find(
        (name) => !this.isUser(name) && this.flatten(name).filament_id === loadedId,
      );
      if (chosen) return { name: chosen, source: "loaded in the printer" };
    }
    const fallback = ([] as string[]).concat(
      (machine.default_filament_profile as string[] | string) ?? [],
    )[0];
    if (fallback && available.includes(fallback))
      return { name: fallback, source: "the printer preset's default" };
    throw new UserError(`Choose a filament. Available for ${machineName}: ${families()}.`);
  }

  /** Settings in which a user preset differs from the system preset it is based on. */
  userChanges(name: string): string[] {
    const parent = this.systemName(name);
    if (parent === name) return [];
    const [own, base] = [this.flatten(name), this.flatten(parent)];
    return Object.keys(own).filter(
      (key) =>
        !METADATA_KEYS.has(key) &&
        !/_settings_id$|^compatible_|^(version|is_custom_defined)$/.test(key) &&
        String(own[key]) !== String(base[key]),
    );
  }

  /** Marks a merged preset the way the command line expects a loaded settings file. */
  forCommandLine(flat: Record<string, unknown>, name: string): Record<string, unknown> {
    const out = { ...flat };
    // With from "User" the command line takes "inherits" as the system preset's name
    // and checks the other presets' compatible_printers against it.
    out.from = "User";
    out.inherits = this.systemName(name);
    out.name = name;
    // Filaments the user created inherit nothing, and saved presets do not say what they are.
    out.type ??= this.get(name)?.kind;
    delete out.instantiation;
    delete out.setting_id;
    delete out.is_custom_defined;
    return out;
  }
}

export interface PresetListing {
  printer: string;
  default_process?: string;
  processes: { name: string; user: boolean; layer_height?: number }[];
  filaments: { family: string; type?: string; user: boolean }[];
}

/** The process and filament presets that fit a printer, for list_presets. */
export function listPresets(
  lib: PresetLibrary,
  model: string,
  nozzle: number,
  filter?: string,
): PresetListing {
  const machineName = lib.machinePreset(model, nozzle);
  const machine = lib.flatten(machineName);
  const match = (s: string) => !filter || s.toLowerCase().includes(filter.toLowerCase());
  const processes = lib
    .choices("process", machineName)
    .filter(match)
    .map((name) => {
      const height = Number([].concat((lib.flatten(name).layer_height as never) ?? [])[0]);
      return { name, user: lib.isUser(name), ...(height > 0 ? { layer_height: height } : {}) };
    });
  const seen = new Map<string, { family: string; type?: string; user: boolean }>();
  for (const name of lib.choices("filament", machineName)) {
    const family = name.split(" @")[0]!;
    if (!match(family) || seen.has(family)) continue;
    const type = ([] as string[]).concat((lib.flatten(name).filament_type as string[] | string) ?? [])[0];
    seen.set(family, { family, ...(type ? { type } : {}), user: lib.isUser(name) });
  }
  const fallback = String(machine.default_print_profile ?? "");
  return {
    printer: machineName,
    ...(fallback ? { default_process: fallback } : {}),
    processes,
    filaments: [...seen.values()].sort((a, b) => a.family.localeCompare(b.family)),
  };
}
