/**
 * Smoke test with the real Bambu Studio: its presets, its command line and what it writes, for the
 * parts the other tests fake. Skipped without Bambu Studio; BAMBU_SMOKE_REQUIRED=1 (CI) makes a
 * missing one a failure. Printers stay fake.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import type { RawReport } from "../../src/printer/status.js";
import { parseHmsFile } from "../../src/studio/hms.js";
import { inspect3mf } from "../../src/studio/inspect.js";
import { locateBambuStudio } from "../../src/studio/locate.js";
import { IDLE_REPORT, PRINTERS } from "../fakes.js";
import { type Connected, connect, type TestEnv, testEnv } from "../helpers.js";

const real = await locateBambuStudio(loadConfig(process.env)).catch(() => undefined);
if (process.env.BAMBU_SMOKE_REQUIRED === "1" && !real)
  throw new Error("BAMBU_SMOKE_REQUIRED is set, but Bambu Studio was not found.");

type Box = [x: number, y: number, z: number, w: number, d: number, h: number];

/** An ASCII STL of boxes. */
function stl(...boxes: Box[]): string {
  const facets: string[] = [];
  for (const [x, y, z, w, d, h] of boxes) {
    const v = (i: number) => `${x + (i & 1 ? w : 0)} ${y + (i & 2 ? d : 0)} ${z + (i & 4 ? h : 0)}`;
    const quads = [
      [0, 2, 3, 1],
      [4, 5, 7, 6],
      [0, 1, 5, 4],
      [2, 6, 7, 3],
      [0, 4, 6, 2],
      [1, 3, 7, 5],
    ];
    for (const [a, b, c, d2] of quads as [number, number, number, number][])
      for (const tri of [
        [a, b, c],
        [a, c, d2],
      ])
        facets.push(
          `facet normal 0 0 0\nouter loop\n${tri.map((i) => `vertex ${v(i)}`).join("\n")}\nendloop\nendfacet`,
        );
  }
  return `solid s\n${facets.join("\n")}\nendsolid s\n`;
}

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
