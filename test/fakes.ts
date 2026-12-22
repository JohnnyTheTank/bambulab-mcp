/**
 * Fakes for tests and the dashboard preview: printers that answer from recorded reports, a Bambu
 * Studio preset folder with a few presets, and a Bambu Studio command line that writes a sliced
 * file like the real one. Nothing here touches the network or starts a program.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CallOptions, PrinterClient } from "../src/printer/client.js";
import type { Announcement } from "../src/printer/discover.js";
import type { Listing } from "../src/printer/ftps.js";
import type { Fan, PrintAction, StartPrintOptions } from "../src/printer/mqtt.js";
import { abortError } from "../src/printer/mqtt.js";
import type { RawReport } from "../src/printer/status.js";
import type { PrinterEntry } from "../src/printers.js";
import { makeArchive } from "../src/studio/archive.js";
import type { StudioLocation } from "../src/studio/locate.js";
import type { StudioRunner } from "../src/studio/slicer.js";

/** A smallest valid JPEG header is enough: the tools pass the bytes through. */
export const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
/** 1×1 PNG. */
export const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

const filler = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`filler_${i}`, i]));

/** An A1 printing from its AMS lite, slot 2 active. */
export const PRINTING_REPORT: RawReport = {
  ...filler,
  gcode_state: "RUNNING",
  subtask_name: "bracket",
  stg_cur: 0,
  mc_percent: 42,
  layer_num: 63,
  total_layer_num: 150,
  mc_remaining_time: 37,
  spd_lvl: 2,
  nozzle_temper: 219.6,
  nozzle_target_temper: 220,
  bed_temper: 65,
  bed_target_temper: 65,
  nozzle_diameter: "0.4",
  nozzle_type: "stainless_steel",
  cooling_fan_speed: "15",
  lights_report: [{ node: "chamber_light", mode: "on" }],
  wifi_signal: "-48dBm",
  hms: [],
  ams: {
    tray_now: "1",
    ams: [
      {
        id: "0",
        tray: [
          {
            id: "0",
            tray_type: "PLA",
            tray_sub_brands: "PLA Basic",
            tray_color: "FFFFFFFF",
            tray_info_idx: "GFA00",
            tag_uid: "0000000000000000",
            remain: -1,
          },
          {
            id: "1",
            tray_type: "PETG",
            tray_sub_brands: "PETG HF",
            tray_color: "000000FF",
            tray_info_idx: "GFG02",
            tag_uid: "A1B2C3D4E5F60708",
            remain: 55,
          },
          { id: "2" },
          { id: "3" },
        ],
      },
    ],
  },
  vt_tray: { id: "254", tray_type: "" },
};

/** An A1 mini, idle, with a spool on the external holder. */
export const IDLE_REPORT: RawReport = {
  ...filler,
  gcode_state: "FINISH",
  subtask_name: "cube",
  mc_percent: 100,
  nozzle_temper: 28,
  nozzle_target_temper: 0,
  bed_temper: 27,
  bed_target_temper: 0,
  nozzle_diameter: "0.6",
  nozzle_type: "hardened_steel",
  lights_report: [{ node: "chamber_light", mode: "off" }],
  hms: [{ attr: 0x03000100, code: 0x00010004 }],
  vt_tray: { id: "254", tray_type: "PETG", tray_color: "FF6A13FF", tray_info_idx: "GFG99" },
};

/** An A1 that calibrates itself, as one reported it (without serial numbers and the ids of its spools). */
export const CALIBRATION_REPORT: RawReport = {
  ...filler,
  print_type: "system",
  gcode_state: "RUNNING",
  gcode_file: "auto_cali_for_user_param.gcode",
  subtask_name: "auto_cali_for_user_param.gcode",
  stg: [13, 25, 31, 3, 14, 1],
  stg_cur: 25,
  mc_percent: 17,
  mc_remaining_time: 15,
  layer_num: 0,
  total_layer_num: 0,
  nozzle_temper: 28,
  nozzle_target_temper: 0,
  bed_temper: 27,
  bed_target_temper: 0,
  // The A1 has no chamber sensor.
  chamber_temper: 5,
  nozzle_diameter: "0.4",
  nozzle_type: "stainless_steel",
  hms: [{ attr: 0x05000500, code: 0x00010031 }],
  ams: {
    tray_now: "255",
    ams: [
      {
        id: "0",
        tray: [
          {
            id: "0",
            tray_type: "PLA",
            tray_sub_brands: "PLA Basic",
            tray_color: "000000FF",
            tray_info_idx: "GFA00",
            tag_uid: "A1B2C3D4E5F60708",
            tray_weight: "1000",
            remain: 26,
          },
          { id: "1" },
          {
            id: "2",
            tray_type: "PLA-S",
            tray_sub_brands: "Support for PLA",
            tray_color: "00000000",
            tray_info_idx: "GFS02",
            tag_uid: "A1B2C3D4E5F60709",
            tray_weight: "500",
            remain: 81,
          },
          { id: "3" },
        ],
      },
    ],
  },
  vt_tray: { id: "254", tray_type: "" },
};

export type WatchStep = RawReport | Error | "time is up" | "silence" | (() => Promise<unknown>);

export interface FakeCall {
  method: string;
  printer: string;
  args: unknown[];
}

/** Printers that answer from `reports`; a printer without a report is unreachable. */
export function fakePrinters(reports: Record<string, RawReport | Error> = {}) {
  const calls: FakeCall[] = [];
  const files: Record<string, Listing> = {};
  /** Printers that send only part of their report. */
  const partial = new Set<string>();
  /**
   * What the printer reports next while somebody watches it; when it runs out, the time is up.
   * "silence" lasts until the watcher gives up, a function until its promise resolves.
   */
  const watched = new Map<string, WatchStep[]>();
  /** Printers that announce themselves on the network. */
  const announced: Announcement[] = [];
  /** Printers found at another address than the list says. */
  const moved = new Map<string, string>();
  /** What goes wrong: "light on", "light off", "snapshot", "download" (which then writes only a part). */
  const broken = new Map<string, Error>();
  /** Files on the SD card with content, by "<printer>:<path>"; upload adds to it. */
  const card = new Map<string, Uint8Array>();
  const record = (method: string, p: PrinterEntry, ...args: unknown[]) =>
    calls.push({ method, printer: p.name, args });
  const reportOf = (p: PrinterEntry) => {
    const r = reports[p.name];
    if (r instanceof Error) throw r;
    if (!r) throw new Error("not reachable");
    return r;
  };
  const ok = async () => ({ confirmed: true });
  const client: PrinterClient = {
    report: async (p: PrinterEntry, _o?: CallOptions) => {
      record("report", p);
      return { report: structuredClone(reportOf(p)), partial: partial.has(p.name) };
    },
    watch: async (p, onReport, o) => {
      record("watch", p, { timeoutMs: o.timeoutMs, goneAfterMs: o.goneAfterMs });
      const steps = watched.get(p.name) ?? [];
      while (steps.length) {
        const step = steps.shift()!;
        if (step === "time is up") return;
        if (step instanceof Error) throw step;
        if (step === "silence") {
          await new Promise<never>((_, reject) => {
            const abort = () => {
              record("watch ended", p);
              reject(abortError());
            };
            if (o.signal?.aborted) abort();
            o.signal?.addEventListener("abort", abort, { once: true });
          });
          return;
        }
        if (typeof step === "function") {
          await step();
          continue;
        }
        const next = { ...reportOf(p), ...step };
        reports[p.name] = next;
        if (onReport(structuredClone(next))) return;
      }
    },
    discover: async () => announced,
    movedTo: (p) => moved.get(p.name),
    setLight: async (p, on) => {
      const report = reportOf(p);
      record("setLight", p, on);
      const failure = broken.get(on ? "light on" : "light off");
      if (failure) throw failure;
      reports[p.name] = { ...report, lights_report: [{ node: "chamber_light", mode: on ? "on" : "off" }] };
      return ok();
    },
    control: async (p, action: PrintAction) => {
      reportOf(p);
      record("control", p, action);
      return ok();
    },
    speed: async (p, level) => {
      record("speed", p, level);
      return ok();
    },
    fan: async (p, fan: Fan, percent) => {
      record("fan", p, fan, percent);
      return ok();
    },
    startPrint: async (p, opts: StartPrintOptions) => {
      record("startPrint", p, opts);
      return ok();
    },
    snapshot: async (p) => {
      reportOf(p);
      record("snapshot", p);
      const failure = broken.get("snapshot");
      if (failure) throw failure;
      return JPEG;
    },
    listFiles: async (p, folder) => {
      reportOf(p);
      record("listFiles", p, folder);
      return (
        files[p.name] ?? {
          "/": [
            { folder: "cache" },
            { name: "bracket.gcode.3mf", size_kb: 812, modified: "2026-12-20 18:02" },
          ],
          "/cache": [{ name: "cube.gcode.3mf", size_kb: 120, modified: "2026-12-19 09:10" }],
        }
      );
    },
    fileInfo: async (p, remote) => {
      reportOf(p);
      const data = card.get(`${p.name}:${remote}`);
      return data && { size: data.length, modified: "Dec 20 18:02" };
    },
    download: async (p, remote, local, o) => {
      reportOf(p);
      record("download", p, remote);
      const data = card.get(`${p.name}:${remote}`);
      if (!data) throw new Error("550 No such file");
      const failure = broken.get("download");
      await writeFile(local, failure ? data.subarray(0, 3) : data);
      if (failure) throw failure;
      o?.onBytes?.(data.length);
    },
    upload: async (p, local, remote) => {
      record("upload", p, local, remote);
      card.set(`${p.name}:${remote}`, new Uint8Array(await readFile(local)));
    },
    deleteFile: async (p, remote) => {
      record("deleteFile", p, remote);
    },
  };
  return { client, calls, files, card, partial, broken, reports, watched, announced, moved };
}

/** A sliced .gcode.3mf as Bambu Studio writes it, reduced to what the server reads. */
export function slicedFile(
  o: {
    model?: string;
    nozzle?: number;
    plates?: { index: number; filaments: { id: number; type: string; color?: string; idx?: string }[] }[];
    total?: number;
  } = {},
): Uint8Array {
  const plates = o.plates ?? [{ index: 1, filaments: [{ id: 1, type: "PETG", color: "#FF6A13" }] }];
  const nozzle = o.nozzle ?? 0.6;
  const model = `Bambu Lab ${o.model ?? "A1 mini"}`;
  const total = o.total ?? Math.max(...plates.flatMap((p) => p.filaments.map((f) => f.id)));
  return makeArchive({
    "Metadata/project_settings.config": JSON.stringify({
      printer_model: model,
      printer_settings_id: `${model} ${nozzle} nozzle`,
      nozzle_diameter: [String(nozzle)],
      filament_settings_id: Array.from({ length: total }, (_, i) => `Filament ${i + 1}`),
    }),
    "Metadata/slice_info.config": `<config>${plates
      .map(
        (p) =>
          `<plate><metadata key="index" value="${p.index}"/><metadata key="prediction" value="2520"/><metadata key="weight" value="11.8"/>${p.filaments
            .map(
              (f) =>
                `<filament id="${f.id}" tray_info_idx="${f.idx ?? ""}" type="${f.type}" color="${f.color ?? "#FFFFFF"}" used_m="1" used_g="3"/>`,
            )
            .join("")}</plate>`,
      )
      .join("")}</config>`,
  });
}

/** A project as Bambu Studio saves it, reduced to what the server reads: plates with so many objects each. */
export function projectFile(
  plates: { objects: number; bed?: string; hidden?: number }[],
  settings: Record<string, unknown> = {},
): Uint8Array {
  let id = 0;
  const items: string[] = [];
  const blocks = plates.map(({ objects, bed, hidden = 0 }, i) => {
    const instances = Array.from({ length: objects + hidden }, (_, n) => {
      id += 1;
      items.push(
        `<item objectid="${id}" transform="1 0 0 0 1 0 0 0 1 50 50 0" printable="${n < objects ? 1 : 0}"/>`,
      );
      return `    <model_instance>\n      <metadata key="object_id" value="${id}"/>\n      <metadata key="instance_id" value="0"/>\n    </model_instance>\n`;
    });
    const type = bed ? `    <metadata key="bed_type" value="${bed}"/>\n` : "";
    return `  <plate>\n    <metadata key="plater_id" value="${i + 1}"/>\n    <metadata key="plater_name" value=""/>\n${type}${instances.join("")}  </plate>\n`;
  });
  return makeArchive({
    "3D/3dmodel.model": `<model><metadata name="Application">BambuStudio-02.09.02.65</metadata><build>${items.join("")}</build></model>`,
    "Metadata/model_settings.config": `<?xml version="1.0"?>\n<config>\n${blocks.join("")}</config>\n`,
    "Metadata/project_settings.config": JSON.stringify({ filament_colour: ["#112233"], ...settings }),
  });
}

/** The printer list used by most tests. Access codes and serials are fake. */
export const PRINTERS = {
  a1: {
    host: "192.0.2.10",
    serial: "SERIAL-A1",
    access_code: "SECRET-A1",
    model: "A1",
    note: "0.4 mm nozzle, AMS lite",
    nozzle_mm: 0.4,
  },
  a1mini: {
    host: "192.0.2.11",
    serial: "SERIAL-A1M",
    access_code: "SECRET-A1M",
    model: "A1 mini",
    nozzle_mm: 0.6,
    plate: "High Temp Plate",
  },
  x1c: { host: "192.0.2.12", serial: "SERIAL-X1C", access_code: "SECRET-X1C", model: "X1C" },
};

const json = (dir: string, name: string, data: unknown) =>
  writeFile(path.join(dir, `${name}.json`), JSON.stringify(data, null, 2));

/** A Bambu Studio preset folder (profiles/BBL) with the A1 and A1 mini, two processes and three filaments. */
export async function writePresets(root: string): Promise<{ systemPresets: string; userPresets: string }> {
  const sys = path.join(root, "profiles", "BBL");
  const user = path.join(root, "user");
  for (const d of ["machine", "process", "filament"]) await mkdir(path.join(sys, d), { recursive: true });
  const m = path.join(sys, "machine");
  await json(m, "fdm_machine_common", {
    type: "machine",
    name: "fdm_machine_common",
    instantiation: "false",
    printable_height: "250",
    nozzle_volume_type: ["Standard"],
  });
  for (const [model, bed, code] of [
    ["A1", "Textured PEI Plate", "A1"],
    ["A1 mini", "Textured PEI Plate", "A1M"],
  ] as const) {
    await json(m, `Bambu Lab ${model}`, {
      type: "machine_model",
      name: `Bambu Lab ${model}`,
      default_bed_type: bed,
      not_support_bed_type: "3D Effect Plate",
    });
    for (const nozzle of ["0.4", "0.6"]) {
      await json(m, `Bambu Lab ${model} ${nozzle} nozzle template start`, {
        type: "machine",
        name: `Bambu Lab ${model} ${nozzle} nozzle template start`,
        instantiation: "false",
        machine_start_gcode: `; start ${model}`,
      });
      await json(m, `Bambu Lab ${model} ${nozzle} nozzle`, {
        type: "machine",
        name: `Bambu Lab ${model} ${nozzle} nozzle`,
        inherits: "fdm_machine_common",
        include: [`Bambu Lab ${model} ${nozzle} nozzle template start`],
        instantiation: "true",
        printer_model: `Bambu Lab ${model}`,
        nozzle_diameter: [nozzle],
        printable_area: model === "A1" ? ["0x0", "256x0", "256x256", "0x256"] : ["0x0", "180x0", "180x180"],
        default_print_profile: `0.20mm Standard @BBL ${code}${nozzle === "0.4" ? "" : ` ${nozzle} nozzle`}`,
        default_filament_profile: [`Bambu PLA Basic @BBL ${code}`],
      });
    }
  }
  const p = path.join(sys, "process");
  await json(p, "fdm_process_common", {
    type: "process",
    name: "fdm_process_common",
    instantiation: "false",
    wall_loops: "2",
    sparse_infill_density: "15%",
    enable_support: "0",
    brim_type: "auto_brim",
  });
  for (const code of ["A1", "A1M"]) {
    const model = code === "A1" ? "A1" : "A1 mini";
    for (const [nozzle, suffix] of [
      ["0.4", ""],
      ["0.6", " 0.6 nozzle"],
    ] as const) {
      const printers = [`Bambu Lab ${model} ${nozzle} nozzle`];
      await json(p, `0.20mm Standard @BBL ${code}${suffix}`, {
        type: "process",
        name: `0.20mm Standard @BBL ${code}${suffix}`,
        inherits: "fdm_process_common",
        instantiation: "true",
        layer_height: "0.2",
        compatible_printers: printers,
      });
      await json(p, `0.16mm Optimal @BBL ${code}${suffix}`, {
        type: "process",
        name: `0.16mm Optimal @BBL ${code}${suffix}`,
        inherits: "fdm_process_common",
        instantiation: "true",
        layer_height: "0.16",
        compatible_printers: printers,
      });
    }
  }
  const f = path.join(sys, "filament");
  await json(f, "fdm_filament_common", {
    type: "filament",
    name: "fdm_filament_common",
    instantiation: "false",
    nozzle_temperature: ["220"],
    required_nozzle_HRC: ["3"],
  });
  for (const code of ["A1", "A1M"]) {
    const model = code === "A1" ? "A1" : "A1 mini";
    const printers = ["0.4", "0.6"].map((n) => `Bambu Lab ${model} ${n} nozzle`);
    await json(f, `Bambu PLA Basic @BBL ${code}`, {
      type: "filament",
      name: `Bambu PLA Basic @BBL ${code}`,
      inherits: "fdm_filament_common",
      instantiation: "true",
      filament_id: "GFA00",
      filament_type: ["PLA"],
      compatible_printers: printers,
    });
    await json(f, `Bambu PETG HF @BBL ${code}`, {
      type: "filament",
      name: `Bambu PETG HF @BBL ${code}`,
      inherits: "fdm_filament_common",
      instantiation: "true",
      filament_id: "GFG02",
      filament_type: ["PETG"],
      nozzle_temperature: ["240"],
      compatible_printers: printers,
    });
    await json(f, `Generic PETG-CF @BBL ${code}`, {
      type: "filament",
      name: `Generic PETG-CF @BBL ${code}`,
      inherits: "fdm_filament_common",
      instantiation: "true",
      filament_id: "GFG98",
      filament_type: ["PETG-CF"],
      required_nozzle_HRC: ["40"],
      compatible_printers: printers,
    });
  }
  // A saved user preset: no "type", the folder says what it is.
  const userProcess = path.join(user, "12345", "process");
  await mkdir(userProcess, { recursive: true });
  await json(userProcess, "My strong A1", {
    name: "My strong A1",
    inherits: "0.20mm Standard @BBL A1",
    from: "User",
    wall_loops: "4",
    sparse_infill_density: "40%",
  });
  return { systemPresets: sys, userPresets: user };
}

export function fakeStudioLocation(presets: { systemPresets: string; userPresets: string }): StudioLocation {
  return { bin: "/fake/BambuStudio", ...presets, version: "02.09.02", source: "default location" };
}

/**
 * Bambu Studio's command line, faked: reads the settings it was given, writes result.json and a
 * sliced .gcode.3mf with project_settings.config (the merged settings, as the real one does),
 * model_settings.config and slice_info.config. `fail` makes it exit like a failed slice.
 */
export function fakeStudioRunner(opts: { fail?: number; unknownKeys?: string[] } = {}) {
  const runs: string[][] = [];
  const runner: StudioRunner = async (_bin, args, { cwd }) => {
    runs.push(args);
    const value = (flag: string) => args[args.indexOf(flag) + 1]!;
    if (opts.fail) {
      await writeFile(
        path.join(cwd, "result.json"),
        JSON.stringify({ return_code: opts.fail, error_string: "" }),
      );
      return { code: opts.fail & 0xff, stdout: "", stderr: "[error] slicing failed" };
    }
    const [machineFile, processFile] = value("--load-settings").split(";");
    const read = async (f: string) => JSON.parse(await readFile(f!, "utf8"));
    const [machine, process, ...filaments] = await Promise.all(
      [machineFile!, processFile!, ...value("--load-filaments").split(";")].map(read),
    );
    const settings: Record<string, unknown> = { ...machine, ...process, ...filaments[0] };
    for (const key of ["filament_settings_id", "filament_colour", "nozzle_temperature"])
      if (filaments.some((f) => key in f)) settings[key] = filaments.flatMap((f) => f[key] ?? "");
    // Every input file prints with the filament named for it; all of them with the first by default.
    const ids = args.includes("--load-filament-ids")
      ? [...new Set(value("--load-filament-ids").split(",").map(Number))].sort()
      : [1];
    const filamentTags = ids
      .map((id) => {
        const f = filaments[id - 1]!;
        return `<filament id="${id}" tray_info_idx="${f.filament_id ?? "GFG02"}" type="${f.filament_type?.[0] ?? "PETG"}" color="${f.filament_colour[0]}" used_m="7.38" used_g="22.18" />`;
      })
      .join("");
    for (const key of opts.unknownKeys ?? []) delete settings[key];
    const archive = makeArchive({
      "Metadata/project_settings.config": JSON.stringify(settings),
      "Metadata/model_settings.config":
        '<?xml version="1.0"?>\n<config>\n  <plate>\n    <metadata key="plater_id" value="1"/>\n    <metadata key="plater_name" value=""/>\n  </plate>\n</config>\n',
      "Metadata/slice_info.config": `<?xml version="1.0"?>\n<config>\n  <header>\n    <header_item key="X-BBL-Client-Version" value="02.09.02.65"/>\n  </header>\n  <plate>\n    <metadata key="index" value="1"/>\n    <metadata key="prediction" value="4867"/>\n    <metadata key="weight" value="22.18"/>\n    <metadata key="support_used" value="false"/>\n    <object identify_id="8" name="cube" skipped="false" />\n    ${filamentTags}\n    <warning msg="not_support_traditional_timelapse" level="2" />\n  </plate>\n</config>\n`,
      "Metadata/plate_1.png": PNG,
      "Metadata/plate_1.gcode": "; gcode\nG28\n",
    });
    await writeFile(path.join(value("--outputdir"), value("--export-3mf")), archive);
    await writeFile(
      path.join(cwd, "result.json"),
      JSON.stringify({ return_code: 0, error_string: "Success." }),
    );
    return { code: 0, stdout: "ok", stderr: "" };
  };
  return { runner, runs };
}
