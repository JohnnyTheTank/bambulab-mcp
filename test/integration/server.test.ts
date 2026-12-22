import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IDLE_REPORT, PRINTERS, PRINTING_REPORT } from "../fakes.js";
import { type Connected, connect, type TestEnv, testEnv } from "../helpers.js";

let t: TestEnv;
let c: Connected;
afterEach(async () => {
  await c?.close();
  await t?.cleanup();
});

const DEFAULT_TOOLS = [
  "check_setup",
  "printer_status",
  "camera_snapshot",
  "list_files",
  "set_light",
  "wait_for_print",
  "show_dashboard",
  "slice_model",
  "list_presets",
  "inspect_3mf",
  "open_in_bambu_studio",
  "record_learning",
  "list_learnings",
  "forget_learning",
];

describe("tools/list", () => {
  it("lists the safe tools only by default, each with all four annotations", async () => {
    t = await testEnv();
    c = await connect(t);
    const { tools } = await c.client.listTools();
    expect(tools.map((x) => x.name)).toEqual(DEFAULT_TOOLS);
    for (const tool of tools) {
      expect(tool.description, tool.name).toMatch(/^(Bambu Lab|Bambu Studio): /);
      expect(tool.title, tool.name).toBeTruthy();
      const a = tool.annotations!;
      for (const key of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) {
        expect(typeof a[key], `${tool.name}.${key}`).toBe("boolean");
      }
    }
    const status = tools.find((x) => x.name === "printer_status")!;
    expect(status.description).toContain('"a1" (A1, 0.4 mm nozzle, AMS lite)');
    expect(JSON.stringify(tools)).not.toContain("SECRET");
  });

  it("adds control and print tools only with their flags", async () => {
    t = await testEnv({ env: { BAMBU_ALLOW_CONTROL: "true" } });
    c = await connect(t);
    let names = (await c.client.listTools()).tools.map((x) => x.name);
    expect(names).toEqual([...DEFAULT_TOOLS, "control_print", "set_speed", "set_fan", "delete_file"]);
    await c.close();
    await t.cleanup();
    t = await testEnv({ env: { BAMBU_ALLOW_PRINT: "yes" } });
    c = await connect(t);
    names = (await c.client.listTools()).tools.map((x) => x.name);
    expect(names).toEqual([...DEFAULT_TOOLS, "upload_file", "start_print"]);
    expect(c.client.getInstructions()).toMatch(/start_print are enabled/);
  });

  it("instructions say what is off", async () => {
    t = await testEnv();
    c = await connect(t);
    expect(c.client.getInstructions()).toMatch(/BAMBU_ALLOW_CONTROL=true enables them/);
    expect(c.client.getInstructions()).toMatch(/BAMBU_ALLOW_PRINT=true enables it/);
  });

  it("starts without a printer list and says how to make one", async () => {
    t = await testEnv({ printers: null });
    c = await connect(t);
    const r = await c.call("printer_status");
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/No printer list.*--init/);
  });
});

describe("printer tools", () => {
  beforeEach(async () => {
    t = await testEnv();
    c = await connect(t);
  });

  it("printer_status reports every printer and keeps going when one is off", async () => {
    const r = await c.call("printer_status");
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(/^a1: RUNNING, "bracket", 42 %/);
    expect(r.text).toMatch(/▶ AMS 1 slot 2 PETG PETG HF #000000 55 %/);
    expect(r.text).toMatch(/a1mini: FINISH/);
    expect(r.text).toMatch(/x1c: no answer from 192\.0\.2\.12/);
    const printers = r.data!.printers as { name: string; camera: string }[];
    expect(printers.map((p) => [p.name, p.camera])).toEqual([
      ["a1", "port6000"],
      ["a1mini", "port6000"],
      ["x1c", "rtsp"],
    ]);
  });

  it("printer_status for one printer, raw, unknown, all failing", async () => {
    expect((await c.call("printer_status", { printer: "a1mini" })).data!.printers).toHaveLength(1);
    const raw = await c.call("printer_status", { printer: "a1", full: true });
    expect((raw.data!.printers as { raw: { mc_percent: number } }[])[0]!.raw.mc_percent).toBe(42);
    const unknown = await c.call("printer_status", { printer: "zz" });
    expect(unknown).toMatchObject({ isError: true });
    expect(unknown.text).toMatch(/Unknown printer "zz". Configured: a1, a1mini, x1c/);
    const off = await c.call("printer_status", { printer: "x1c" });
    expect(off.isError).toBe(true);
  });

  it("camera_snapshot returns a JPEG without structuredContent", async () => {
    const r = await c.call("camera_snapshot", { printer: "a1" });
    expect(r.isError).toBe(false);
    expect(r.images).toHaveLength(1);
    expect(r.images[0]!.mimeType).toBe("image/jpeg");
    expect(r.data).toBeUndefined();
    const off = await c.call("camera_snapshot", { printer: "x1c" });
    expect(off.isError).toBe(true);
  });

  it("list_files lists the card and checks the folder", async () => {
    const r = await c.call("list_files", { printer: "a1" });
    expect(r.text).toMatch(/SD card of a1:\n\/: 1 file, 1 folder/);
    expect(r.text).toContain("bracket.gcode.3mf (812 KB, 2026-12-20 18:02)");
    await c.call("list_files", { printer: "a1", folder: "/timelapse" });
    expect(c.printers.calls.at(-1)).toMatchObject({ method: "listFiles", args: ["/timelapse"] });
    const bad = await c.call("list_files", { printer: "a1", folder: "/../etc" });
    expect(bad).toMatchObject({ isError: true });
  });

  it("set_light switches the light", async () => {
    const r = await c.call("set_light", { printer: "a1mini", on: true });
    expect(r.text).toBe("The light of a1mini is on.");
    expect(c.printers.calls.at(-1)).toMatchObject({ method: "setLight", printer: "a1mini", args: [true] });
  });

  it("check_setup reports printers, Bambu Studio, ffmpeg need and flags", async () => {
    const r = await c.call("check_setup");
    expect(r.text).toMatch(/- a1: 192\.0\.2\.10, A1, camera port6000, 0\.4 mm nozzle/);
    expect(r.text).toMatch(/- x1c: 192\.0\.2\.12, X1 Carbon, camera rtsp/);
    expect(r.text).toMatch(/Bambu Studio 02\.09\.02/);
    expect(r.text).toMatch(/Presets: 2 printer models, 1 saved user preset/);
    // The fake presets have no X1 Carbon.
    expect(r.text).toMatch(/x1c: Bambu Studio has no presets for the model "X1C"/);
    expect(r.text).toMatch(/Print control: off/);
    expect(r.data!.allow_print).toBe(false);
    const probed = await c.call("check_setup", { probe_printers: true });
    expect(probed.text).toMatch(/- a1 answers \(state RUNNING\)/);
    expect(probed.text).toMatch(/x1c: no answer/);
  });
});

describe("printers on the network", () => {
  beforeEach(async () => {
    t = await testEnv();
    c = await connect(t);
  });

  it("names a new address and printers that are not in the list, without serial numbers", async () => {
    c.printers.moved.set("a1", "192.168.1.77");
    c.printers.announced.push(
      { serial: PRINTERS.a1.serial, host: "192.168.1.77", model: "A1" },
      { serial: "0390NEWSERIAL", host: "192.168.1.88", model: "P1S", name: "Garage" },
    );
    const setup = await c.call("check_setup", { probe_printers: true });
    expect(setup.text).toMatch(/a1 is at 192\.168\.1\.77 now, not at 192\.0\.2\.10/);
    expect(setup.text).toMatch(
      /"Garage" \(P1S\) at 192\.168\.1\.88 is on this network but not in the printer list/,
    );
    expect(setup.data!.other_printers).toEqual([{ host: "192.168.1.88", model: "P1S", name: "Garage" }]);
    expect(JSON.stringify(setup.data)).not.toContain("0390NEWSERIAL");
    const status = await c.call("printer_status", { printer: "a1" });
    expect(status.text).toMatch(/found at 192\.168\.1\.77/);
    expect(status.data!.printers).toMatchObject([{ moved_to: "192.168.1.77" }]);
  });
});

describe("control tools", () => {
  beforeEach(async () => {
    t = await testEnv({ env: { BAMBU_ALLOW_CONTROL: "1", BAMBU_ALLOW_PRINT: "1" } });
    c = await connect(t, { reports: { a1: PRINTING_REPORT, a1mini: IDLE_REPORT } });
  });

  it("pauses a print, refuses to stop it without confirm", async () => {
    expect((await c.call("control_print", { printer: "a1", action: "pause" })).text).toBe(
      'a1: print "bracket" paused.',
    );
    const stop = await c.call("control_print", { printer: "a1", action: "stop" });
    expect(stop.isError).toBe(true);
    expect(stop.text).toMatch(/confirm: true only after they agreed/);
    expect(c.printers.calls.filter((x) => x.method === "control")).toHaveLength(1);
    expect((await c.call("control_print", { printer: "a1", action: "stop", confirm: true })).text).toMatch(
      /stopped/,
    );
    const idle = await c.call("control_print", { printer: "a1mini", action: "pause" });
    expect(idle.text).toMatch(/not printing \(state FINISH\)/);
    expect((await c.call("control_print", { printer: "a1", action: "resume" })).text).toMatch(/not paused/);
  });

  it("sets speed and fans", async () => {
    expect((await c.call("set_speed", { printer: "a1", level: "sport" })).text).toBe(
      "a1: speed set to sport.",
    );
    expect(c.printers.calls.at(-1)).toMatchObject({ method: "speed", args: [3] });
    expect((await c.call("set_speed", { printer: "a1mini", level: "sport" })).isError).toBe(true);
    expect((await c.call("set_fan", { printer: "a1", fan: "part", percent: 60 })).text).toMatch(
      /part fan set to 60 %/,
    );
  });

  it("deletes a file only with confirm", async () => {
    c.printers.card.set("a1:/cache/x.gcode.3mf", new Uint8Array(5 * 1024));
    const asked = await c.call("delete_file", { printer: "a1", path: "/cache/x.gcode.3mf" });
    expect(asked.isError).toBe(true);
    expect(asked.text).toMatch(/5 KB, saved Dec 20 18:02\. It cannot be restored/);
    const r = await c.call("delete_file", { printer: "a1", path: "/cache/x.gcode.3mf", confirm: true });
    expect(r.text).toBe("Deleted /cache/x.gcode.3mf on a1.");
  });

  it("deletes neither the file being printed nor one that is not there", async () => {
    c.printers.card.set("a1:/cache/bracket.gcode.3mf", new Uint8Array(1024));
    const args = { printer: "a1", confirm: true };
    expect((await c.call("delete_file", { ...args, path: "/cache/bracket.gcode.3mf" })).text).toMatch(
      /is the file a1 is printing/,
    );
    expect((await c.call("delete_file", { ...args, path: "/none.gcode.3mf" })).text).toMatch(/There is no/);
    c.printers.partial.add("a1");
    c.printers.card.set("a1:/x.gcode.3mf", new Uint8Array(1024));
    expect((await c.call("delete_file", { ...args, path: "/x.gcode.3mf" })).text).toMatch(/only part/);
    expect(c.printers.calls.filter((x) => x.method === "deleteFile")).toHaveLength(0);
  });
});

describe("resources and prompts", () => {
  beforeEach(async () => {
    t = await testEnv();
    c = await connect(t);
  });

  it("serves the printer list without secrets, a status and presets", async () => {
    const list = await c.client.readResource({ uri: "bambu://printers" });
    const text = (list.contents[0] as { text: string }).text;
    expect(JSON.parse(text).map((p: { name: string }) => p.name)).toEqual(["a1", "a1mini", "x1c"]);
    expect(text).not.toContain("SECRET");
    const templates = await c.client.listResources();
    expect(templates.resources.map((r) => r.uri)).toContain("bambu://printer/a1");
    const status = await c.client.readResource({ uri: "bambu://printer/a1" });
    expect(JSON.parse((status.contents[0] as { text: string }).text).status.state).toBe("RUNNING");
    const presets = await c.client.readResource({ uri: "bambu://presets/a1" });
    expect(JSON.parse((presets.contents[0] as { text: string }).text).printer).toBe(
      "Bambu Lab A1 0.4 nozzle",
    );
    await expect(c.client.readResource({ uri: "bambu://printer/zz" })).rejects.toThrow(/Unknown printer/);
  });

  it("offers prompts", async () => {
    const { prompts } = await c.client.listPrompts();
    expect(prompts.map((p) => p.name)).toEqual(["check_printers", "prepare_print", "watch_print"]);
    const p = await c.client.getPrompt({
      name: "prepare_print",
      arguments: { file: "/m/part.stl", filament: "PETG" },
    });
    const text = (p.messages[0]!.content as { text: string }).text;
    expect(text).toMatch(/Prepare \/m\/part\.stl for printing\.\nFilament: PETG\./);
    expect(text).toMatch(/open_in_bambu_studio/);
  });
});
