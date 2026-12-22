import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeArchive, readEntryText } from "../../src/studio/archive.js";
import { CALIBRATION_REPORT, fakeStudioRunner, IDLE_REPORT, PRINTING_REPORT, projectFile } from "../fakes.js";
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

  it("copies, resizes and turns a model, in the order the command line works", async () => {
    c = await connect(t);
    const lid = path.join(t.dir, "lid.stl");
    await writeFile(lid, "solid lid\nendsolid\n");
    const args = { printer: "a1", file: model };
    await c.call("slice_model", {
      ...args,
      more_files: [{ file: lid }],
      copies: 3,
      scale: 1.5,
      rotate: { x: 90, z: -45 },
    });
    const run = c.runner.runs[0]!;
    expect(run.slice(run.indexOf("--arrange"), run.indexOf("--outputdir"))).toEqual(
      "--arrange 2 --orient 0 --ensure-on-bed --rotate-x 90 --rotate -45 --scale 1.5 --clone-objects 3,3 --slice 0".split(
        " ",
      ),
    );
    await c.call("slice_model", { ...args, arrange: true, copies: 1, scale: 1 });
    const plain = c.runner.runs[1]!;
    expect(plain[plain.indexOf("--arrange") + 1]).toBe("1");
    for (const flag of ["--scale", "--clone-objects", "--rotate"]) expect(plain).not.toContain(flag);
    const joined = await c.call("slice_model", {
      ...args,
      more_files: [{ file: lid }],
      assemble: true,
      copies: 2,
    });
    expect(joined.text).toMatch(/does not copy it/);
    expect((await c.call("slice_model", { ...args, plate_number: 1 })).text).toMatch(/cube\.stl is none/);
    // Any other 3MF is loaded as often as it is wanted.
    const hook = path.join(t.dir, "hook.3mf");
    await writeFile(hook, makeArchive({ "3D/3dmodel.model": "<model/>" }));
    await c.call("slice_model", { printer: "a1", file: hook, copies: 3 });
    expect(c.runner.runs.at(-1)!.slice(-4)).toEqual(["sliced.gcode.3mf", hook, hook, hook]);
  });

  it("keeps the plates and the layout of a project", async () => {
    c = await connect(t);
    const file = path.join(t.dir, "box.3mf");
    const a1 = { printer_model: "Bambu Lab A1", printable_area: ["0x0", "256x0", "256x256", "0x256"] };
    await writeFile(file, projectFile([{ objects: 1 }, { objects: 1, bed: "Cool Plate" }], a1));
    const args = { printer: "a1", file };
    const r = await c.call("slice_model", { ...args, plate_number: 2 });
    expect(r.isError, r.text).toBe(false);
    // Its own plate type counts when neither the call nor the printer list names one.
    expect(r.data).toMatchObject({
      output: path.join(t.dir, "box-plate2-a1.gcode.3mf"),
      plate: "Cool Plate",
    });
    const run = c.runner.runs[0]!;
    expect([run[run.indexOf("--arrange") + 1], run[run.indexOf("--slice") + 1]]).toEqual(["2", "2"]);
    expect(run.at(-1)).toBe(file);

    expect((await c.call("slice_model", { ...args, plate_number: 3 })).text).toMatch(/2 plates, no plate 3/);
    expect((await c.call("slice_model", { ...args, copies: 2 })).text).toMatch(/Name the one to copy/);
    expect(c.runner.runs).toHaveLength(1);
    // The fake makes one object, whatever is asked for: like Bambu Studio when the copies do not fit.
    const crowded = await c.call("slice_model", { ...args, copies: 4, plate_number: 1 });
    expect(crowded.text).toMatch(/Only 1 of 4 copies fit/);
    expect(c.runner.runs[1]).toEqual(expect.arrayContaining(["--repetitions", "4"]));

    // A plate this printer does not have is replaced by its usual one.
    const foreign = path.join(t.dir, "foreign.3mf");
    await writeFile(foreign, projectFile([{ objects: 1, bed: "Some New Plate" }], a1));
    const usual = await c.call("slice_model", { printer: "a1", file: foreign });
    expect(usual.data!.plate).toBe("Textured PEI Plate");
    expect(usual.text).toMatch(/names the build plate "Some New Plate".*sliced for the Textured PEI Plate/);
    expect(path.basename(c.runner.runs[2]!.at(-1)!)).toBe("project.3mf");

    // a1mini: another bed, and the printer list names the plate that is on it.
    const mini = await c.call("slice_model", { printer: "a1mini", file });
    expect(mini.text).toMatch(/made for a Bambu Lab A1 with another bed, so its objects were arranged anew/);
    expect(mini.data!.plate).toBe("High Temp Plate");
    const other = c.runner.runs[3]!;
    expect(other[other.indexOf("--arrange") + 1]).toBe("1");
    expect(path.basename(other.at(-1)!)).toBe("project.3mf");
  });

  it("tells when the loaded spool may not last", async () => {
    const ams = structuredClone(CALIBRATION_REPORT.ams!);
    ams.tray_now = "0";
    ams.ams![0]!.tray![0]!.remain = 2;
    c = await connect(t, { reports: { a1: { ...IDLE_REPORT, nozzle_diameter: "0.4", ams } } });
    const r = await c.call("slice_model", { printer: "a1", file: model });
    expect(r.text).toMatch(/AMS 1 slot 1 \(PLA #000000\) holds about 20 g and the print needs 22\.2 g/);
  });

  it("shows signs of life to clients that ask for progress", async () => {
    const slow = fakeStudioRunner();
    const { runner } = slow;
    slow.runner = async (...args) => {
      await new Promise((done) => setTimeout(done, 5200));
      return runner(...args);
    };
    c = await connect(t, { runner: slow });
    const seen: string[] = [];
    await c.client.callTool(
      { name: "slice_model", arguments: { printer: "a1", file: model } },
      { onprogress: (p) => seen.push(p.message ?? "") },
    );
    expect(seen).toEqual(["Slicing cube.stl: 5 s"]);
  }, 15_000);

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
    const second = await c.call("inspect_3mf", { file, include_preview: true, plate_number: 2 });
    expect(second.images).toHaveLength(0);
    expect(second.text).toMatch(/holds no thumbnail of plate 2/);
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
