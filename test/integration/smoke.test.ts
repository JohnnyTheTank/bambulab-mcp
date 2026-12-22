/**
 * Smoke test with the real Bambu Studio: its presets, its command line and what it writes, for the
 * parts the other tests fake. Skipped without Bambu Studio; BAMBU_SMOKE_REQUIRED=1 (CI) makes a
 * missing one a failure. Printers stay fake.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import type { RawReport } from "../../src/printer/status.js";
import { makeArchive, patchArchive, readEntryText } from "../../src/studio/archive.js";
import { parseHmsFile } from "../../src/studio/hms.js";
import { inspect3mf } from "../../src/studio/inspect.js";
import { locateBambuStudio } from "../../src/studio/locate.js";
import { PresetLibrary } from "../../src/studio/presets.js";
import { IDLE_REPORT, PRINTERS } from "../fakes.js";
import { type Connected, connect, type TestEnv, testEnv } from "../helpers.js";

const real = await locateBambuStudio(loadConfig(process.env)).catch(() => undefined);
if (process.env.BAMBU_SMOKE_REQUIRED === "1" && !real)
  throw new Error("BAMBU_SMOKE_REQUIRED is set, but Bambu Studio was not found.");

type Box = [x: number, y: number, z: number, w: number, d: number, h: number];

const TRIANGLES = (
  [
    [0, 2, 3, 1],
    [4, 5, 7, 6],
    [0, 1, 5, 4],
    [2, 6, 7, 3],
    [0, 4, 6, 2],
    [1, 3, 7, 5],
  ] as [number, number, number, number][]
).flatMap(([a, b, c, d]) => [
  [a, b, c],
  [a, c, d],
]);
const corner = ([x, y, z, w, d, h]: Box, i: number) => [
  x + (i & 1 ? w : 0),
  y + (i & 2 ? d : 0),
  z + (i & 4 ? h : 0),
];

/** An ASCII STL of boxes. */
function stl(...boxes: Box[]): string {
  const facets = boxes.flatMap((box) =>
    TRIANGLES.map(
      (tri) =>
        `facet normal 0 0 0\nouter loop\n${tri.map((i) => `vertex ${corner(box, i).join(" ")}`).join("\n")}\nendloop\nendfacet`,
    ),
  );
  return `solid s\n${facets.join("\n")}\nendsolid s\n`;
}

/** A 3MF of one box as other programs write it, e.g. OpenSCAD. */
function foreign3mf(box: Box): Uint8Array {
  const vertices = Array.from({ length: 8 }, (_, i) => {
    const [x, y, z] = corner(box, i);
    return `<vertex x="${x}" y="${y}" z="${z}"/>`;
  }).join("");
  const triangles = TRIANGLES.map(([a, b, c]) => `<triangle v1="${a}" v2="${b}" v3="${c}"/>`).join("");
  const type = "application/vnd.";
  return makeArchive({
    "[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="${type}openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="${type}ms-package.3dmanufacturing-3dmodel+xml"/></Types>`,
    "_rels/.rels": `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>`,
    "3D/3dmodel.model": `<?xml version="1.0" encoding="UTF-8"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="1" type="model"><mesh><vertices>${vertices}</vertices><triangles>${triangles}</triangles></mesh></object></resources><build><item objectid="1"/></build></model>`,
  });
}

const MODEL = "3D/3dmodel.model";
const ITEM = /(<item [^>]*transform="(?:\S+ ){9})(\S+) (\S+) ([^"]*)"/g;
/** Where the objects of a project lie: x and y of each. */
const places = async (file: string) =>
  [...(await readEntryText(file, MODEL)).matchAll(ITEM)].map((m) => [Number(m[2]), Number(m[3])]);
/** What prints on each plate. */
const objects = async (file: string) => (await inspect3mf(file)).plates.map((p) => p.objects.length);

const report = (nozzle: string, slots: [string, string, string][] = []): RawReport => ({
  ...IDLE_REPORT,
  nozzle_diameter: nozzle,
  ...(slots.length
    ? {
        ams: {
          tray_now: "0",
          ams: [
            {
              id: "0",
              tray: slots.map(([tray_type, tray_info_idx, color], i) => ({
                id: String(i),
                tray_type,
                tray_info_idx,
                tray_color: `${color}FF`,
              })),
            },
          ],
        },
      }
    : {}),
});

describe.skipIf(!real)("with the real Bambu Studio", { timeout: 180_000 }, () => {
  let t: TestEnv;
  let c: Connected;
  let cube: string;
  beforeEach(async () => {
    t = await testEnv({
      env: { BAMBU_ALLOW_PRINT: "1" },
      printers: { ...PRINTERS, h2d: { ...PRINTERS.a1, model: "H2D", nozzle_mm: 0.4 } },
    });
    c = await connect(t, {
      studio: real!,
      realRunner: true,
      reports: {
        a1: report("0.4", [
          ["PETG", "GFG00", "0000FF"],
          ["PLA", "GFA00", "FF0000"],
        ]),
        a1mini: report("0.6"),
        h2d: report("0.4"),
      },
    });
    cube = path.join(t.dir, "cube.stl");
    await writeFile(cube, stl([0, 0, 0, 12, 12, 6]));
  });
  afterEach(async () => {
    await c.close();
    await t.cleanup();
  });

  it("slices for the loaded filament; the result starts on that printer only", async () => {
    const r = await c.call("slice_model", {
      printer: "a1",
      file: cube,
      settings: { wall_loops: 4, nozzle_temperature: 245 },
    });
    expect(r.text).toMatch(/Sliced|sliced/);
    expect(r.data).toMatchObject({
      printer: "Bambu Lab A1 0.4 nozzle",
      filament: "Bambu PETG Basic @BBL A1",
    });
    const file = r.data!.output as string;
    const info = await inspect3mf(file);
    expect(info.changed_settings).toEqual({ process: ["wall_loops"], filament: ["nozzle_temperature"] });
    expect(info.plates[0]!.filaments[0]).toMatchObject({
      type: "PETG",
      color: "#0000FF",
      tray_info_idx: "GFG00",
    });
    expect((await c.call("upload_file", { printer: "a1mini", file })).text).toMatch(/does not fit a1mini/);
    expect((await c.call("upload_file", { printer: "a1", file, path: "/x.gcode.3mf" })).isError).toBe(false);
    await c.call("start_print", { printer: "a1", path: "/x.gcode.3mf", confirm: true });
    expect(c.printers.calls.at(-1)).toMatchObject({ method: "startPrint", args: [{ amsMapping: [0] }] });
  });

  it("slices two models in two filaments and joins them", async () => {
    const text = path.join(t.dir, "text.stl");
    await writeFile(text, stl([3, 3, 6, 6, 6, 1]));
    const args = {
      printer: "a1",
      file: cube,
      more_files: [{ file: text, filament: 2 }],
      filaments: ["PETG Basic", "Bambu PLA Basic"],
      assemble: true,
      settings: { nozzle_temperature: [246, 217] },
    };
    const r = await c.call("slice_model", args);
    expect(r.isError, r.text).toBe(false);
    expect(r.text).not.toMatch(/asked for/);
    const info = await inspect3mf(r.data!.output as string);
    expect(info.plates[0]!.objects).toHaveLength(1);
    expect(info.plates[0]!.filaments).toMatchObject([
      { id: 1, type: "PETG", color: "#0000FF" },
      { id: 2, type: "PLA", color: "#FF0000" },
    ]);
  });

  it("prints a single model with the filament named for it", async () => {
    const r = await c.call("slice_model", {
      printer: "a1",
      file: cube,
      filaments: ["PETG Basic", "Bambu PLA Basic"],
      file_filament: 2,
    });
    expect(r.isError, r.text).toBe(false);
    const info = await inspect3mf(r.data!.output as string);
    expect(info.plates[0]!.filaments.map((f) => f.id)).toEqual([2]);
    expect(r.text).toMatch(/Filament 1 is not used/);
  });

  it("puts the support interface in its own filament", async () => {
    const table = path.join(t.dir, "table.stl");
    await writeFile(table, stl([0, 0, 0, 8, 8, 10], [0, 0, 10, 30, 8, 2]));
    const r = await c.call("slice_model", {
      printer: "a1",
      file: table,
      filaments: ["PETG Basic", "Bambu Support For PLA/PETG"],
      settings: { enable_support: true, support_interface_filament: 2 },
    });
    expect(r.isError, r.text).toBe(false);
    expect((await inspect3mf(r.data!.output as string)).plates[0]!.filaments.map((f) => f.id)).toEqual([
      1, 2,
    ]);
  });

  it("slices for the H2D and the A1 mini", async () => {
    for (const [printer, name] of [
      ["h2d", "Bambu Lab H2D 0.4 nozzle"],
      ["a1mini", "Bambu Lab A1 mini 0.6 nozzle"],
    ]) {
      const r = await c.call("slice_model", {
        printer,
        file: cube,
        filaments: ["Bambu PLA Basic", "Bambu PETG HF"],
        settings: { nozzle_temperature: [216, 244] },
      });
      expect(r.isError, r.text).toBe(false);
      expect(r.text).not.toMatch(/asked for/);
      expect(r.data!.printer).toBe(name);
    }
  });

  /** Slices for the A1 and returns the file. */
  const sliced = async (args: Record<string, unknown>) => {
    const r = await c.call("slice_model", { printer: "a1", ...args });
    expect(r.isError, r.text).toBe(false);
    return r.data!.output as string;
  };
  /** A project like one saved in Bambu Studio's window, from a sliced file. */
  const project = async (name: string, from: string) => {
    const file = path.join(t.dir, `${name}.3mf`);
    await copyFile(from, file);
    return file;
  };

  it("makes copies of STL and other 3MF files, resizes and turns them", async () => {
    expect(await objects(await sliced({ file: cube, copies: 3 }))).toEqual([3]);
    const hook = path.join(t.dir, "hook.3mf");
    await writeFile(hook, foreign3mf([0, 0, 0, 20, 10, 5]));
    expect(await objects(await sliced({ file: hook, copies: 3 }))).toEqual([3]);
    // 20 × 10 × 5 mm on its long side and half as big again: 15 mm high, in layers of 0.2 mm.
    const turned = await sliced({
      file: hook,
      rotate: { x: 90 },
      scale: 1.5,
      settings: { layer_height: 0.2 },
    });
    const gcode = await readEntryText(turned, "Metadata/plate_1.gcode");
    expect(gcode).toMatch(/max_z_height: 15\.00/);
  });

  it("keeps the layout of a project, and arranges it when asked or for another bed", async () => {
    const file = await project("own-layout", await sliced({ file: cube, copies: 2 }));
    const spots = ["40 200", "150 60"];
    let n = 0;
    const model = (await readEntryText(file, MODEL)).replace(
      ITEM,
      (_, start, _x, _y, z) => `${start}${spots[n++]} ${z}"`,
    );
    await patchArchive(file, { [MODEL]: model });
    // The slicer names the middle of an object, the file its corner: the distance stays.
    const distance = async (f: string) => {
      const [a, b] = await places(f);
      return [b![0]! - a![0]!, b![1]! - a![1]!].map(Math.round);
    };
    expect(await distance(await sliced({ file }))).toEqual([110, -140]);
    expect(await distance(await sliced({ file, arrange: true }))).not.toEqual([110, -140]);
    const mini = await c.call("slice_model", { printer: "a1mini", file });
    expect(mini.isError, mini.text).toBe(false);
    expect(mini.text).toMatch(/arranged anew/);
    expect(await objects(await sliced({ file, copies: 3 }))).toEqual([6]);
  });

  it("slices one plate of a project, and says when copies do not fit", async () => {
    const wide = path.join(t.dir, "wide.stl");
    await writeFile(wide, stl([0, 0, 0, 200, 200, 0.4]));
    const file = await project("two-plates", await sliced({ file: wide, copies: 2 }));
    const second = await inspect3mf(await sliced({ file, plate_number: 2 }));
    expect(second.plates.map((p) => p.index)).toEqual([2]);
    const all = await inspect3mf(await sliced({ file }));
    expect(all.plates.map((p) => p.index)).toEqual([1, 2]);
    const crowded = await c.call("slice_model", { printer: "a1", file, plate_number: 2, copies: 2 });
    expect(crowded.text).toMatch(/Only 1 of 2 copies fit/);
  });

  it("heats the bed for the plate that is asked for, not the one the project names", async () => {
    const file = await project("other-plate", await sliced({ file: cube, plate: "Textured PEI Plate" }));
    const out = await sliced({ file, plate: "Supertack Plate", filament: "Bambu PLA Basic" });
    const gcode = await readEntryText(out, "Metadata/plate_1.gcode");
    expect(gcode).toMatch(/^; curr_bed_type = Supertack Plate$/m);
    expect((await inspect3mf(out)).plate_type).toBe("Supertack Plate");
  });

  it("slices with a filament the user created", async () => {
    const userPresets = path.join(t.dir, "user");
    const base = path.join(userPresets, "1", "filament", "base");
    await mkdir(base, { recursive: true });
    const name = "Acme PETG @Bambu Lab A1 0.4 nozzle";
    const {
      type: _,
      setting_id: _id,
      instantiation: _i,
      ...own
    } = new PresetLibrary(real!.systemPresets, userPresets).flatten("Bambu PETG HF @BBL A1");
    Object.assign(own, { name, inherits: "", from: "User", filament_id: "P1234567" });
    await writeFile(path.join(base, "acme.json"), JSON.stringify(own));
    await c.close();
    c = await connect(t, {
      studio: { ...real!, userPresets },
      realRunner: true,
      reports: { a1: report("0.4") },
    });
    const info = await inspect3mf(await sliced({ file: cube, filament: "Acme PETG" }));
    expect(info.filaments).toEqual([name]);
    expect(info.plates[0]!.filaments[0]!.tray_info_idx).toBe("P1234567");
  });

  it("refuses unknown settings and models that do not fit", async () => {
    const bad = await c.call("slice_model", { printer: "a1", file: cube, settings: { wall_loopz: 3 } });
    expect(bad.text).toMatch(/knows no setting "wall_loopz"/);
    const huge = path.join(t.dir, "huge.stl");
    await writeFile(huge, stl([0, 0, 0, 400, 400, 5]));
    const r = await c.call("slice_model", { printer: "a1", file: huge });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/could not slice/);
  });

  it("finds texts for error codes", () => {
    const dir = path.join(real!.systemPresets, "..", "..", "hms");
    expect(existsSync(dir)).toBe(true);
    const files = readdirSync(dir).filter((f) => /^hms_en_[0-9A-Z]{3}\.json$/.test(f));
    expect(files.length).toBeGreaterThan(0);
    const texts = parseHmsFile(readFileSync(path.join(dir, files[0]!), "utf8"));
    expect(texts.hms.size).toBeGreaterThan(100);
    expect(texts.print.size).toBeGreaterThan(20);
  });
});
