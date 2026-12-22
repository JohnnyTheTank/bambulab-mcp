/** Uploading, starting, stopping and deleting: the checks against the printer and the user's approval. */
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RawReport } from "../../src/printer/status.js";
import { IDLE_REPORT, PRINTERS, PRINTING_REPORT, slicedFile } from "../fakes.js";
import { type Connected, type ConnectOptions, connect, type TestEnv, testEnv } from "../helpers.js";

let t: TestEnv;
let c: Connected;
const tray = (id: number, type: string, color: string, idx = "") => ({
  id: String(id),
  tray_type: type,
  tray_color: `${color}FF`,
  tray_info_idx: idx,
});
/** An idle A1 with an AMS: white PLA, black PETG, blue PETG, slot 4 empty. */
const A1_IDLE: RawReport = {
  ...IDLE_REPORT,
  nozzle_diameter: "0.4",
  ams: {
    tray_now: "255",
    ams: [
      {
        id: "0",
        tray: [
          tray(0, "PLA", "FFFFFF", "GFA00"),
          tray(1, "PETG", "000000", "GFG02"),
          tray(2, "PETG", "0000FF", "GFG00"),
          { id: "3" },
        ],
      },
    ],
  },
};
const PETG_SPOOL: RawReport = { ...IDLE_REPORT, vt_tray: tray(254, "PETG", "FF6A13", "GFG02") };
const started = () => c.printers.calls.filter((x) => x.method === "startPrint");
const uploads = () => c.printers.calls.filter((x) => x.method === "upload");

async function setup(opts: ConnectOptions = {}, env: Record<string, string> = {}) {
  t = await testEnv({ env: { BAMBU_ALLOW_CONTROL: "1", BAMBU_ALLOW_PRINT: "1", ...env } });
  c = await connect(t, { reports: { a1: A1_IDLE, a1mini: PETG_SPOOL }, ...opts });
}
afterEach(async () => {
  await c?.close();
  await t?.cleanup();
});

async function local(name: string, data: Uint8Array | string) {
  const file = path.join(t.dir, name);
  await writeFile(file, data);
  return file;
}
const put = (printer: string, data: Uint8Array, name = "/p.gcode.3mf") =>
  c.printers.card.set(`${printer}:${name}`, data);
const start = (printer: string, args: Record<string, unknown> = {}) =>
  c.call("start_print", { printer, path: "/p.gcode.3mf", ...args });

describe("upload_file", () => {
  beforeEach(() => setup());

  it("copies a fitting file and replaces one only with overwrite", async () => {
    const file = await local("part.gcode.3mf", slicedFile());
    const r = await c.call("upload_file", { printer: "a1mini", file });
    expect(r.text).toMatch(/to \/part\.gcode\.3mf on a1mini\. start_print/);
    expect(r.data).toMatchObject({ replaced: false });
    const again = await c.call("upload_file", { printer: "a1mini", file });
    expect(again.isError).toBe(true);
    expect(again.text).toMatch(/already on a1mini .*overwrite: true/);
    expect(uploads()).toHaveLength(1);
    const forced = await c.call("upload_file", { printer: "a1mini", file, overwrite: true });
    expect(forced.text).toMatch(/replacing the old file/);
  });

  it("refuses files for another printer or nozzle, unsliced and broken ones", async () => {
    const other = await local("a.gcode.3mf", slicedFile({ model: "X1 Carbon" }));
    expect((await c.call("upload_file", { printer: "a1mini", file: other })).text).toMatch(
      /sliced for a X1 Carbon, but a1mini is a A1 mini/,
    );
    const nozzle = await local("b.gcode.3mf", slicedFile({ nozzle: 0.4 }));
    expect((await c.call("upload_file", { printer: "a1mini", file: nozzle })).text).toMatch(
      /0\.4 mm nozzle, but a1mini has a 0\.6 mm nozzle/,
    );
    const unsliced = await local("c.gcode.3mf", slicedFile({ plates: [], total: 1 }));
    expect((await c.call("upload_file", { printer: "a1mini", file: unsliced })).text).toMatch(/not sliced/);
    const broken = await local("d.gcode.3mf", "x".repeat(2048));
    expect((await c.call("upload_file", { printer: "a1mini", file: broken })).text).toMatch(/not a readable/);
    expect(uploads()).toHaveLength(0);
  });

  it("says that a part of the file is on the card when the upload breaks off", async () => {
    c.printers.client.upload = async () => {
      throw new Error("the connection broke");
    };
    const file = await local("part.gcode.3mf", slicedFile());
    const r = await c.call("upload_file", { printer: "a1mini", file });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/connection broke.*A part of \/part\.gcode\.3mf may be on the SD card/);
  });

  it("never replaces the file being printed", async () => {
    await c.close();
    c = await connect(t, { reports: { a1: PRINTING_REPORT } });
    put("a1", slicedFile(), "/bracket.gcode.3mf");
    const file = await local("bracket.gcode.3mf", slicedFile({ model: "A1", nozzle: 0.4 }));
    const r = await c.call("upload_file", { printer: "a1", file, overwrite: true });
    expect(r.text).toMatch(/is the file a1 is printing/);
    expect(uploads()).toHaveLength(0);
  });
});

describe("start_print", () => {
  beforeEach(() => setup());

  it("shows the plan without confirm and starts with it", async () => {
    put("a1mini", slicedFile());
    const plan = await start("a1mini");
    expect(plan.isError).toBe(true);
    expect(plan.text).toMatch(/confirm: true only after they agreed/);
    expect(plan.text).toMatch(
      /Plate 1, 42 min, 11\.8 g; PETG #FF6A13 from external spool \(PETG #FF6A13\)\./,
    );
    expect(started()).toHaveLength(0);
    const r = await start("a1mini", { confirm: true });
    // The check of the call before still holds, so the file is not copied again.
    expect(c.printers.calls.filter((x) => x.method === "download")).toHaveLength(1);
    expect(r.text).toMatch(
      /a1mini starts \/p\.gcode\.3mf \(plate 1, PETG #FF6A13 from external spool \(PETG #FF6A13\)\)/,
    );
    expect(started()[0]).toMatchObject({
      args: [{ file: "/p.gcode.3mf", plate: 1, useAms: false, amsMapping: [254], bedLeveling: true }],
    });
  });

  it("chooses the AMS slot by material, then colour, and leaves unused filaments out", async () => {
    put(
      "a1",
      slicedFile({
        model: "A1",
        nozzle: 0.4,
        total: 3,
        plates: [
          {
            index: 1,
            filaments: [
              { id: 1, type: "PETG", color: "#1010F0" },
              { id: 3, type: "PLA", color: "#FF0000" },
            ],
          },
        ],
      }),
    );
    expect((await start("a1", { confirm: true })).isError).toBe(false);
    expect(started()[0]).toMatchObject({ args: [{ useAms: true, amsMapping: [2, -1, 0] }] });
  });

  it("refuses a file for another printer or nozzle, whatever is accepted", async () => {
    put("a1", slicedFile({ model: "A1 mini", nozzle: 0.4 }));
    const all = { confirm: true, accept_filament_mismatch: true };
    expect((await start("a1", all)).text).toMatch(/sliced for a A1 mini, but a1 is a A1/);
    put("a1", slicedFile({ model: "A1", nozzle: 0.6 }));
    expect((await start("a1", all)).text).toMatch(/0\.6 mm nozzle, but a1 has a 0\.4 mm nozzle/);
    expect(started()).toHaveLength(0);
  });

  it("refuses the wrong material unless the user accepts it", async () => {
    put(
      "a1",
      slicedFile({ model: "A1", nozzle: 0.4, plates: [{ index: 1, filaments: [{ id: 1, type: "ABS" }] }] }),
    );
    const none = await start("a1", { confirm: true });
    expect(none.text).toMatch(
      /no AMS slot holds the material of filament 1 \(ABS #FFFFFF\); loaded: AMS 1 slot 1/,
    );
    // Accepting does not invent a slot.
    expect((await start("a1", { confirm: true, accept_filament_mismatch: true })).isError).toBe(true);
    const wrong = await start("a1", { confirm: true, ams_mapping: [1] });
    expect(wrong.text).toMatch(/would print from AMS 1 slot 2 \(PETG #000000\).*accept_filament_mismatch/);
    expect((await start("a1", { confirm: true, ams_mapping: [3] })).text).toMatch(
      /slot 4, needed for .* is empty or its material is not set/,
    );
    expect(started()).toHaveLength(0);
    const accepted = await start("a1", { confirm: true, ams_mapping: [1], accept_filament_mismatch: true });
    expect(accepted.text).toMatch(/Material differs, accepted/);
    expect(started()[0]).toMatchObject({ args: [{ amsMapping: [1] }] });
  });

  it("prints from the external spool when the mapping says so, and refuses contradictions", async () => {
    await c.close();
    const vt_tray = tray(254, "PETG", "FF6A13", "GFG02");
    c = await connect(t, { reports: { a1: { ...A1_IDLE, vt_tray } } });
    put("a1", slicedFile({ model: "A1", nozzle: 0.4 }));
    expect((await start("a1", { confirm: true, ams_mapping: [1], use_ams: false })).text).toMatch(/use_ams/);
    expect((await start("a1", { confirm: true, ams_mapping: [254] })).isError).toBe(false);
    expect(started()[0]).toMatchObject({ args: [{ useAms: false, amsMapping: [254] }] });
    put(
      "a1",
      slicedFile({ model: "A1", nozzle: 0.4, total: 1, plates: [{ index: 1, filaments: [] }] }),
      "/e.gcode.3mf",
    );
    expect((await start("a1", { confirm: true, path: "/e.gcode.3mf" })).text).toMatch(/does not say which/);
  });

  it("starts and replaces nothing from a partial report", async () => {
    await c.close();
    c = await connect(t, { reports: { a1: { nozzle_temper: 220, bed_temper: 65 } } });
    c.printers.partial.add("a1");
    const data = slicedFile({ model: "A1", nozzle: 0.4 });
    put("a1", data);
    expect((await start("a1", { confirm: true })).text).toMatch(/only part of its status/);
    const file = await local("p.gcode.3mf", data);
    expect((await c.call("upload_file", { printer: "a1", file, overwrite: true })).text).toMatch(
      /only part of its status/,
    );
    expect(started()).toHaveLength(0);
    expect(uploads()).toHaveLength(0);
  });

  it("refuses when the printer list has no model or the report no nozzle", async () => {
    const { model: _, ...noModel } = PRINTERS.a1;
    await writeFile(t.printersFile, JSON.stringify({ a1: noModel }));
    put("a1", slicedFile({ model: "X1 Carbon", nozzle: 0.4 }));
    expect((await start("a1", { confirm: true })).text).toMatch(/cannot be checked: a1 has no "model"/);
    await writeFile(t.printersFile, JSON.stringify(PRINTERS));
    put("a1mini", slicedFile());
    c.printers.reports.a1mini = { ...PETG_SPOOL, nozzle_diameter: undefined };
    expect((await start("a1mini", { confirm: true })).text).toMatch(/did not report its nozzle/);
    expect(started()).toHaveLength(0);
  });

  it("checks the external spool next to an AMS, and never accepts an empty slot", async () => {
    c.printers.reports.a1 = { ...A1_IDLE, vt_tray: tray(254, "PLA", "FFFFFF") };
    put("a1", slicedFile({ model: "A1", nozzle: 0.4 }));
    expect((await start("a1", { confirm: true, use_ams: false })).text).toMatch(
      /would print from external spool \(PLA #FFFFFF\)/,
    );
    const empty = await start("a1", { confirm: true, ams_mapping: [3], accept_filament_mismatch: true });
    expect(empty.isError).toBe(true);
    expect(started()).toHaveLength(0);
  });

  it("looks again after reading the file, and asks again when the spools changed", async () => {
    put(
      "a1",
      slicedFile({
        model: "A1",
        nozzle: 0.4,
        plates: [{ index: 1, filaments: [{ id: 1, type: "PETG", color: "#000000" }] }],
      }),
    );
    const download = c.printers.client.download;
    c.printers.client.download = async (...args) => {
      await download(...args);
      c.printers.reports.a1 = PRINTING_REPORT;
    };
    expect((await start("a1", { confirm: true })).text).toMatch(/busy \(state RUNNING\)/);
    c.printers.reports.a1 = A1_IDLE;
    expect((await start("a1")).text).toMatch(/from AMS 1 slot 2/);
    const slots = [tray(0, "PETG", "000000"), tray(1, "PLA", "FFFFFF")];
    c.printers.reports.a1 = { ...A1_IDLE, ams: { tray_now: "255", ams: [{ id: "0", tray: slots }] } };
    const changed = await start("a1", { confirm: true });
    expect(changed.text).toMatch(/Something changed since the user was asked.*[\s\S]*from AMS 1 slot 1/);
    expect(started()).toHaveLength(0);
    expect((await start("a1", { confirm: true })).isError).toBe(false);
    expect(started()[0]).toMatchObject({ args: [{ amsMapping: [0] }] });
  });

  it("asks which plate, and names missing files and busy printers", async () => {
    const plate = (index: number) => ({ index, filaments: [{ id: 1, type: "PETG" }] });
    put("a1mini", slicedFile({ plates: [plate(1), plate(3)] }));
    expect((await start("a1mini", { confirm: true })).text).toMatch(/sliced plates 1, 3/);
    expect((await start("a1mini", { confirm: true, plate: 2 })).text).toMatch(/no sliced plate 2/);
    expect((await start("a1mini", { confirm: true, plate: 3 })).isError).toBe(false);
    expect(started()[0]).toMatchObject({ args: [{ plate: 3 }] });
    expect((await start("a1mini", { path: "/none.gcode.3mf" })).text).toMatch(/There is no \/none/);
    await c.close();
    c = await connect(t, { reports: { a1: PRINTING_REPORT } });
    expect((await start("a1", { confirm: true })).text).toMatch(/busy \(state RUNNING\)/);
  });

  it("leaves printers with several nozzles to Bambu Studio", async () => {
    await c.close();
    const info = [{ id: 0 }, { id: 1 }];
    c = await connect(t, { reports: { a1: { ...A1_IDLE, device: { extruder: { info } } } } });
    put("a1", slicedFile({ model: "A1", nozzle: 0.4 }));
    expect((await start("a1", { confirm: true })).text).toMatch(/several nozzles.*open_in_bambu_studio/);
  });
});

describe("approval", () => {
  const stop = { printer: "a1", action: "stop" };
  const controls = () => c.printers.calls.filter((x) => x.method === "control");

  it("asks with the client's dialog when confirm is missing", async () => {
    const asked: string[] = [];
    let answer = true;
    await setup({
      reports: { a1: PRINTING_REPORT },
      elicit: (m) => {
        asked.push(m);
        return { action: "accept", content: { confirm: answer } };
      },
    });
    expect((await c.call("control_print", stop)).text).toMatch(/stopped/);
    expect(asked[0]).toMatch(/^Stopping the print on a1\?\nJob: bracket, 42 % done\. The print is lost\./);
    answer = false;
    const no = await c.call("control_print", stop);
    expect(no.isError).toBe(true);
    expect(no.text).toMatch(/not done, the confirmation dialog was declined/);
    expect(controls()).toHaveLength(1);
    // The user agreed in the conversation: no second question.
    await c.call("control_print", { ...stop, confirm: true });
    expect(asked).toHaveLength(2);
    expect(controls()).toHaveLength(2);
  });

  it("does not stop another job than the one in the dialog", async () => {
    await setup({
      reports: { a1: PRINTING_REPORT },
      elicit: () => {
        c.printers.reports.a1 = { ...PRINTING_REPORT, subtask_name: "vase" };
        return { action: "accept", content: { confirm: true } };
      },
    });
    expect((await c.call("control_print", stop)).text).toMatch(
      /not done\. Something changed[\s\S]*Job: vase/,
    );
    expect(controls()).toHaveLength(0);
  });

  it("BAMBU_REQUIRE_DIALOG: confirm: true alone is not enough", async () => {
    let action: "accept" | "decline" = "decline";
    await setup(
      {
        reports: { a1: PRINTING_REPORT },
        elicit: () => (action === "accept" ? { action, content: { confirm: true } } : { action }),
      },
      { BAMBU_REQUIRE_DIALOG: "true" },
    );
    const no = await c.call("control_print", { ...stop, confirm: true });
    expect(no.isError).toBe(true);
    expect(no.text).not.toMatch(/call again/);
    action = "accept";
    expect((await c.call("control_print", { ...stop, confirm: true })).isError).toBe(false);
    expect(controls()).toHaveLength(1);
    await c.close();
    c = await connect(t, { reports: { a1: PRINTING_REPORT } });
    put("a1", slicedFile(), "/x.gcode.3mf");
    const r = await c.call("delete_file", { printer: "a1", path: "/x.gcode.3mf", confirm: true });
    expect(r.text).toMatch(/needs a confirmation dialog .*does not support/);
    expect(c.printers.calls.filter((x) => x.method === "deleteFile")).toHaveLength(0);
  });
});
