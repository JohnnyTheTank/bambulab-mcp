import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readEntryText } from "../../src/studio/archive.js";
import { fakeStudioRunner, IDLE_REPORT, PRINTING_REPORT } from "../fakes.js";
import { type Connected, connect, fakeGui, type TestEnv, testEnv } from "../helpers.js";

let t: TestEnv;
let c: Connected;
let model: string;
beforeEach(async () => {
  t = await testEnv();
  model = path.join(t.dir, "cube.stl");
  await writeFile(model, "solid cube\nendsolid\n");
});
afterEach(async () => {
  await c?.close();
  await t?.cleanup();
});

const settingsOf = async (file: string) =>
  JSON.parse(await readEntryText(file, "Metadata/project_settings.config"));

describe("slice_model", () => {
  it("slices for the printer's live nozzle and loaded filament", async () => {
    c = await connect(t);
    const r = await c.call("slice_model", { printer: "a1", file: model });
    expect(r.isError).toBe(false);
    const out = path.join(t.dir, "cube-a1.gcode.3mf");
    expect(r.data).toMatchObject({
      output: out,
      printer: "Bambu Lab A1 0.4 nozzle",
      process: "0.20mm Standard @BBL A1",
      filament: "Bambu PETG HF @BBL A1",
      filament_source: "loaded in the printer",
      plate: "Textured PEI Plate",
      print_time: "1 h 21 min",
      filament_g: 22.18,
    });
    expect(r.text).toMatch(/Next: open_in_bambu_studio/);
    const args = c.runner.runs[0]!;
    expect(args).toContain("--export-3mf");
    expect(args.at(-1)).toBe(model);
    const used = await settingsOf(out);
    expect(used.different_settings_to_system).toEqual(["", "", ""]);
    expect(await readEntryText(out, "Metadata/model_settings.config")).toContain(
      '<metadata key="bed_type" value="Textured PEI Plate"/>',
    );
  });

  it("applies process, filament, plate and settings and lists them as changed", async () => {
    c = await connect(t);
    const out = path.join(t.dir, "out", "x.gcode.3mf");
    const r = await c.call("slice_model", {
      printer: "a1mini",
      file: model,
      process: "0.16",
      filament: "PLA Basic",
      settings: {
        wall_loops: 4,
        sparse_infill_density: "25%",
        nozzle_temperature: 230,
        enable_support: true,
      },
      output: out,
    });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({
      printer: "Bambu Lab A1 mini 0.6 nozzle",
      process: "0.16mm Optimal @BBL A1M 0.6 nozzle",
      filament: "Bambu PLA Basic @BBL A1M",
      plate: "High Temp Plate",
      changed_settings: {
        wall_loops: "4",
        sparse_infill_density: "25%",
        nozzle_temperature: "230",
        enable_support: "1",
      },
    });
    const used = await settingsOf(out);
    expect(used.wall_loops).toBe("4");
    expect(used.nozzle_temperature).toEqual(["230"]);
    expect(used.different_settings_to_system).toEqual([
      "enable_support;sparse_infill_density;wall_loops",
      "nozzle_temperature",
      "",
    ]);
  });

  it("keeps a user preset's own settings for Bambu Studio's window", async () => {
    c = await connect(t);
    await c.call("slice_model", { printer: "a1", file: model, process: "My strong A1" });
    const used = await settingsOf(path.join(t.dir, "cube-a1.gcode.3mf"));
    expect(used.different_settings_to_system[0]).toBe("sparse_infill_density;wall_loops");
    expect(used.inherits_group).toEqual(["0.20mm Standard @BBL A1", "", ""]);
  });

  it("warns about abrasive filament on a soft nozzle and notes a nozzle mismatch", async () => {
    c = await connect(t, {
      reports: { a1: { ...PRINTING_REPORT, nozzle_diameter: "0.6" }, a1mini: IDLE_REPORT },
    });
    const r = await c.call("slice_model", { printer: "a1", file: model, filament: "PETG-CF" });
    expect(r.data!.printer).toBe("Bambu Lab A1 0.6 nozzle");
    expect(r.text).toMatch(/wears a stainless steel nozzle/);
    expect(r.text).toMatch(/reports a 0.6 mm nozzle, the printer list says 0.4 mm/);
  });

  it("works when the printer does not answer, from the printer list", async () => {
    c = await connect(t, { reports: {} });
    const r = await c.call("slice_model", { printer: "a1", file: model });
    expect(r.isError).toBe(false);
    expect(r.data!.filament_source).toBe("the printer preset's default");
    expect(r.text).toMatch(/a1 did not answer/);
    const noNozzle = await c.call("slice_model", { printer: "x1c", file: model });
    expect(noNozzle.text).toMatch(/no "nozzle_mm"/);
  });

  it("never replaces a file unless asked to", async () => {
    c = await connect(t);
    const again = () => c.call("slice_model", { printer: "a1", file: model });
    expect((await again()).data!.output).toBe(path.join(t.dir, "cube-a1.gcode.3mf"));
    expect((await again()).data!.output).toBe(path.join(t.dir, "cube-a1-2.gcode.3mf"));
    const output = path.join(t.dir, "mine.gcode.3mf");
    await writeFile(output, "mine");
    const refused = await c.call("slice_model", { printer: "a1", file: model, output });
    expect(refused.text).toMatch(/exists already.*overwrite: true/);
    expect(c.runner.runs).toHaveLength(2);
    expect(await readFile(output, "utf8")).toBe("mine");
    const r = await c.call("slice_model", { printer: "a1", file: model, output, overwrite: true });
    expect(r.data!.output).toBe(output);
    expect((await readFile(output)).length).toBeGreaterThan(100);
  });

  it("slices several models with several filaments", async () => {
    c = await connect(t);
    const lid = path.join(t.dir, "lid.stl");
    await writeFile(lid, "solid lid\nendsolid\n");
    const args = { printer: "a1", file: model, filaments: ["PLA Basic", "PETG HF"] };
    const r = await c.call("slice_model", {
      ...args,
      more_files: [{ file: lid, filament: 2 }],
      settings: { nozzle_temperature: [221, 243], wall_loops: 4 },
    });
    expect(r.isError).toBe(false);
    expect(r.data!.filaments).toEqual(["Bambu PLA Basic @BBL A1", "Bambu PETG HF @BBL A1"]);
    expect(r.text).toMatch(/Plate 1: .*filament 1 PLA #\w+ 22.18 g, filament 2 PETG/);
    const run = c.runner.runs[0]!;
    expect(run[run.indexOf("--load-filament-ids") + 1]).toBe("1,2");
    expect(run.slice(-2)).toEqual([model, lid]);
    const used = await settingsOf(r.data!.output as string);
    expect(used.different_settings_to_system).toEqual([
      "wall_loops",
      "nozzle_temperature",
      "nozzle_temperature",
      "",
    ]);
    expect(used.inherits_group).toHaveLength(4);

    expect(r.data!.changed_settings).toEqual({ nozzle_temperature: "221, 243", wall_loops: "4" });
    expect(r.text).not.toMatch(/asked for/);
    const one = await c.call("slice_model", { ...args, settings: { nozzle_temperature: 255 } });
    expect(one.text).toMatch(/needs one value per filament: a list of 2/);
    const list = await c.call("slice_model", { ...args, settings: { wall_loops: [3, 4] } });
    expect(list.text).toMatch(/not a filament setting/);

    expect((await c.call("slice_model", args)).text).toMatch(/Filament 2 is not used by the model/);
    const missing = await c.call("slice_model", { ...args, more_files: [{ file: lid, filament: 3 }] });
    expect(missing.text).toMatch(/lid\.stl asks for filament 3, but only 2 are given/);
    expect((await c.call("slice_model", { ...args, filament: "PLA" })).text).toMatch(/either/);
    expect((await c.call("slice_model", { ...args, assemble: true })).text).toMatch(/more_files/);
  });

  it("explains bad input and failed slices", async () => {
    c = await connect(t, { runner: fakeStudioRunner({ fail: -50 }) });
    expect((await c.call("slice_model", { printer: "a1", file: "cube.stl" })).text).toMatch(/absolute path/);
    expect((await c.call("slice_model", { printer: "a1", file: path.join(t.dir, "none.stl") })).text).toMatch(
      /no file/,
    );
    const sliced = path.join(t.dir, "x.gcode.3mf");
    await writeFile(sliced, "x");
    expect((await c.call("slice_model", { printer: "a1", file: sliced })).text).toMatch(/already sliced/);
    expect(
      (await c.call("slice_model", { printer: "a1", file: model, settings: { inherits: "x" } })).text,
    ).toMatch(/cannot be changed/);
    const failed = await c.call("slice_model", { printer: "a1", file: model });
    expect(failed.isError).toBe(true);
    expect(failed.text).toMatch(
      /could not slice the model for Bambu Lab A1 0.4 nozzle: the plate is empty or the model does not fit/,
    );
  });

  it("refuses settings Bambu Studio does not know", async () => {
    c = await connect(t, { runner: fakeStudioRunner({ unknownKeys: ["wall_loopz"] }) });
    const r = await c.call("slice_model", { printer: "a1", file: model, settings: { wall_loopz: 3 } });
    expect(r.text).toMatch(/knows no setting "wall_loopz"/);
  });

  it("says how to install Bambu Studio when it is missing", async () => {
    c = await connect(t, { studio: null });
    const r = await c.call("slice_model", { printer: "a1", file: model });
    expect(r.text).toMatch(/Bambu Studio was not found/);
    const setup = await c.call("check_setup");
    expect(setup.text).toMatch(/Bambu Studio was not found.*printer tools work without it/);
  });
});

describe("list_presets, inspect_3mf, open_in_bambu_studio", () => {
  it("lists presets for the live nozzle or a given one", async () => {
    c = await connect(t);
    const r = await c.call("list_presets", { printer: "a1" });
    expect(r.text).toMatch(/Presets for Bambu Lab A1 0.4 nozzle:/);
    expect(r.text).toMatch(/0.20mm Standard @BBL A1 \(default\)/);
    expect(r.text).toMatch(/My strong A1 \[user\]/);
    const other = await c.call("list_presets", { printer: "a1", nozzle: 0.6, filter: "PETG" });
    expect(other.data!.printer).toBe("Bambu Lab A1 0.6 nozzle");
    expect((other.data!.filaments as unknown[]).length).toBe(2);
  });

  it("inspects a sliced file with its thumbnail", async () => {
    c = await connect(t);
    await c.call("slice_model", { printer: "a1", file: model, settings: { wall_loops: 3 } });
    const file = path.join(t.dir, "cube-a1.gcode.3mf");
    const r = await c.call("inspect_3mf", { file });
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(/cube-a1\.gcode\.3mf \(\d+ KB\): sliced\./);
    expect(r.text).toMatch(
      /Presets: Bambu Lab A1 0.4 nozzle · 0.20mm Standard @BBL A1 · Bambu PETG HF @BBL A1 · Textured PEI Plate/,
    );
    expect(r.text).toMatch(/Changed from the presets: wall_loops/);
    expect(r.text).toMatch(/Plate 1, 1 h 21 min, 22.18 g, filament: PETG #000000 22.18 g, objects: cube/);
    expect(r.data!.slicer_version).toBe("02.09.02.65");
    const withPreview = await c.call("inspect_3mf", { file, include_preview: true });
    expect(withPreview.images).toHaveLength(1);
    expect(withPreview.data).toBeUndefined();
  });

  it("opens a file in Bambu Studio", async () => {
    const gui = fakeGui("darwin");
    c = await connect(t, { gui, studio: { ...t.studio, appBundle: "/Applications/BambuStudio.app" } });
    const r = await c.call("open_in_bambu_studio", { file: model });
    expect(r.text).toBe(`Opened ${model} in Bambu Studio.`);
    expect(gui.ran).toEqual([["open", "-a", "/Applications/BambuStudio.app", model]]);
    await c.close();
    const linux = fakeGui("linux");
    c = await connect(t, { gui: linux });
    await c.call("open_in_bambu_studio", { file: model });
    expect(linux.spawned).toEqual([["/fake/BambuStudio", model]]);
    const bad = await c.call("open_in_bambu_studio", { file: path.join(t.dir, "x.txt") });
    expect(bad.isError).toBe(true);
  });
});
