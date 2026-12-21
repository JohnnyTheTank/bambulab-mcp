import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { strFromU8 } from "fflate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeArchive, patchArchive, readArchive, readEntryText } from "../../src/studio/archive.js";
import { describeInspection, inspect3mf, parseModelObjects } from "../../src/studio/inspect.js";
import {
  defaultUserPresets,
  findSystemPresets,
  installHint,
  locateBambuStudio,
} from "../../src/studio/locate.js";
import { listPresets, PresetLibrary } from "../../src/studio/presets.js";
import { exitReason, printDuration, sameSetting, withPlateType } from "../../src/studio/slicer.js";
import { PNG, writePresets } from "../fakes.js";

let dir: string;
let lib: PresetLibrary;
beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "bambulab-studio-"));
  const p = await writePresets(path.join(dir, "studio"));
  lib = new PresetLibrary(p.systemPresets, p.userPresets);
});
afterAll(() => rm(dir, { recursive: true, force: true }));

describe("presets", () => {
  it("merges inherited and included presets", () => {
    const m = lib.flatten("Bambu Lab A1 0.4 nozzle");
    expect(m.printable_height).toBe("250");
    expect(m.machine_start_gcode).toBe("; start A1");
    expect(m.name).toBe("Bambu Lab A1 0.4 nozzle");
    expect(m.include).toBeUndefined();
  });

  it("finds machine, process and filament presets", () => {
    const machineName = lib.machinePreset("A1", 0.4);
    const machine = lib.flatten(machineName);
    expect(lib.processPreset(undefined, machineName, machine)).toBe("0.20mm Standard @BBL A1");
    expect(lib.processPreset("0.16", machineName, machine)).toBe("0.16mm Optimal @BBL A1");
    expect(lib.processPreset("My strong A1", machineName, machine)).toBe("My strong A1");
    expect(() => lib.processPreset("0.12", machineName, machine)).toThrow(/No process preset "0.12"/);
    expect(lib.filamentPreset("PETG HF", undefined, machineName, machine).name).toBe("Bambu PETG HF @BBL A1");
    expect(lib.filamentPreset("PETG-CF", undefined, machineName, machine).name).toBe(
      "Generic PETG-CF @BBL A1",
    );
    expect(lib.filamentPreset(undefined, "GFG02", machineName, machine)).toEqual({
      name: "Bambu PETG HF @BBL A1",
      source: "loaded in the printer",
    });
    expect(lib.filamentPreset(undefined, "UNKNOWN", machineName, machine).source).toBe(
      "the printer preset's default",
    );
    expect(() => lib.filamentPreset("Wood", undefined, machineName, machine)).toThrow(
      /Available: Bambu PETG HF/,
    );
  });

  it("explains unknown models and nozzles", () => {
    expect(() => lib.machinePreset("A1", 0.8)).toThrow(
      /For this model it has: Bambu Lab A1 0.4 nozzle, Bambu Lab A1 0.6 nozzle/,
    );
    expect(() => lib.machinePreset("Q9", 0.4)).toThrow(/Set "model".*A1, A1 mini/);
    expect(lib.models()).toEqual(["A1", "A1 mini"]);
  });

  it("knows user presets and what they change", () => {
    expect(lib.isUser("My strong A1")).toBe(true);
    expect(lib.systemName("My strong A1")).toBe("0.20mm Standard @BBL A1");
    expect(lib.userChanges("My strong A1").sort()).toEqual(["sparse_infill_density", "wall_loops"]);
    const cli = lib.forCommandLine(lib.flatten("My strong A1"), "My strong A1");
    expect(cli).toMatchObject({ from: "User", inherits: "0.20mm Standard @BBL A1", name: "My strong A1" });
  });

  it("lists presets for a printer", () => {
    const listing = listPresets(lib, "A1", 0.4);
    expect(listing.printer).toBe("Bambu Lab A1 0.4 nozzle");
    expect(listing.default_process).toBe("0.20mm Standard @BBL A1");
    expect(listing.processes.map((p) => p.name)).toEqual([
      "0.16mm Optimal @BBL A1",
      "0.20mm Standard @BBL A1",
      "My strong A1",
    ]);
    expect(listing.processes[2]).toMatchObject({ user: true, layer_height: 0.2 });
    expect(listing.filaments.map((f) => f.family)).toEqual([
      "Bambu PETG HF",
      "Bambu PLA Basic",
      "Generic PETG-CF",
    ]);
    expect(listPresets(lib, "A1", 0.4, "petg").filaments).toHaveLength(2);
  });

  it("explains a missing preset folder", () => {
    expect(() => new PresetLibrary(path.join(dir, "none"), dir).presets()).toThrow(/presets were not found/);
  });
});

describe("slicer helpers", () => {
  it("compares settings like Bambu Studio writes them", () => {
    expect(sameSetting("25%", "25 %")).toBe(true);
    expect(sameSetting("3", 3)).toBe(true);
    expect(sameSetting("25%", "25")).toBe(false);
    expect(sameSetting("outer_only", "no_brim")).toBe(false);
  });
  it("explains exit codes and durations", () => {
    expect(exitReason(-50)).toMatch(/does not fit/);
    expect(exitReason(-50 & 0xff)).toMatch(/does not fit/);
    expect(exitReason(7)).toBeUndefined();
    expect(printDuration(4867)).toBe("1 h 21 min");
    expect(printDuration(600)).toBe("10 min");
    expect(printDuration(0)).toBeUndefined();
  });
  it("writes the plate type into the plate once", () => {
    const xml = '<config>\n  <plate>\n    <metadata key="plater_name" value=""/>\n  </plate>\n</config>';
    const out = withPlateType(xml, "High Temp Plate");
    expect(out).toContain('<metadata key="bed_type" value="High Temp Plate"/>');
    expect(withPlateType(out, "Cool Plate")).toBe(out);
    expect(() => withPlateType("<config/>", "Cool Plate")).toThrow(/no plate/);
  });
});

describe("archive and inspect", () => {
  it("patches entries and keeps the rest", async () => {
    const file = path.join(dir, "a.3mf");
    await writeFile(file, makeArchive({ "a.txt": "one", "img.png": PNG }));
    await patchArchive(file, { "a.txt": "two", "b/c.txt": "three" });
    const entries = await readArchive(file);
    expect(Object.keys(entries).sort()).toEqual(["a.txt", "b/c.txt", "img.png"]);
    expect(strFromU8(entries["a.txt"]!)).toBe("two");
    expect(Buffer.from(entries["img.png"]!).equals(PNG)).toBe(true);
    expect(await readEntryText(file, "missing")).toBe("");
  });

  it("reads an unsliced 3MF", async () => {
    const file = path.join(dir, "model.3mf");
    await writeFile(
      file,
      makeArchive({
        "3D/3dmodel.model":
          '<model><resources><object id="1" name="bracket" type="model"/><object id="2" name="lid"/></resources></model>',
        "Metadata/thumbnail.png": PNG,
      }),
    );
    const info = await inspect3mf(file);
    expect(info.sliced).toBe(false);
    expect(info.objects).toEqual(["bracket", "lid"]);
    expect(info.thumbnail?.entry).toBe("Metadata/thumbnail.png");
    expect(describeInspection(info)).toMatch(/not sliced.*\nObjects: bracket, lid/s);
    expect(parseModelObjects("<model/>")).toEqual([]);
  });

  it("refuses what it cannot read", async () => {
    await expect(inspect3mf("relative.3mf")).rejects.toThrow(/absolute/);
    await expect(inspect3mf(path.join(dir, "none.3mf"))).rejects.toThrow(/no file/);
    const stl = path.join(dir, "x.stl");
    await writeFile(stl, "solid");
    await expect(inspect3mf(stl)).rejects.toThrow(/Only .3mf/);
    const broken = path.join(dir, "broken.3mf");
    await writeFile(broken, "not a zip");
    await expect(inspect3mf(broken)).rejects.toThrow(/not a readable 3MF/);
  });
});

describe("locate Bambu Studio", () => {
  it("finds an explicit executable, its folder, or an app bundle", async () => {
    if (process.platform === "win32") return;
    const root = path.join(dir, "BambuStudio.app");
    const bin = path.join(root, "Contents", "MacOS", "BambuStudio");
    await mkdir(path.dirname(bin), { recursive: true });
    await mkdir(path.join(root, "Contents", "Resources", "profiles", "BBL"), { recursive: true });
    await writeFile(bin, "#!/bin/sh\n");
    await chmod(bin, 0o755);
    const ctx = { platform: "darwin" as const, home: dir, env: { PATH: "" } };
    const viaApp = await locateBambuStudio({ studioPath: root }, ctx);
    expect(viaApp).toMatchObject({ bin, appBundle: root, source: "BAMBU_STUDIO_PATH" });
    expect(viaApp?.systemPresets).toBe(path.join(root, "Contents", "Resources", "profiles", "BBL"));
    expect(viaApp?.userPresets).toBe(path.join(dir, "Library", "Application Support", "BambuStudio", "user"));
    expect((await locateBambuStudio({ studioPath: bin }, ctx))?.bin).toBe(bin);
    expect((await locateBambuStudio({ studioPath: path.dirname(bin) }, ctx))?.bin).toBe(bin);
    await expect(locateBambuStudio({ studioPath: path.join(dir, "nothing") }, ctx)).rejects.toThrow(
      /BAMBU_STUDIO_PATH/,
    );
    expect(await locateBambuStudio({}, { platform: "linux", home: dir, env: { PATH: "" } })).toBeUndefined();
    expect(
      (await locateBambuStudio({}, { platform: "linux", home: dir, env: { PATH: path.dirname(bin) } }))
        ?.source,
    ).toBe("PATH");
  });

  it("knows each system's user preset folder and install hint", () => {
    expect(
      defaultUserPresets({
        platform: "win32",
        env: { APPDATA: "C:\\Users\\u\\AppData\\Roaming" },
        home: "C:\\Users\\u",
      }),
    ).toContain("BambuStudio");
    expect(defaultUserPresets({ platform: "linux", env: {}, home: "/home/u" })).toBe(
      path.join("/home/u", ".config", "BambuStudio", "user"),
    );
    expect(installHint("darwin")).toMatch(/brew install --cask bambu-studio/);
    expect(installHint("win32")).toMatch(/winget/);
    expect(installHint("linux")).toMatch(/Flatpak/);
    expect(findSystemPresets("/nowhere/bin/bambu-studio")).toMatch(/profiles[/\\]BBL$/);
  });
});
