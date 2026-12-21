import { describe, expect, it } from "vitest";
import { code8, externalSpool, slicingFacts, statusLine, summarizeReport } from "../../src/printer/status.js";
import { IDLE_REPORT, PRINTING_REPORT } from "../fakes.js";

const NOW = new Date(2026, 11, 21, 20, 0);

describe("summarizeReport", () => {
  it("summarizes a running print", () => {
    const s = summarizeReport(PRINTING_REPORT, false, NOW);
    expect(s).toMatchObject({
      state: "RUNNING",
      job: "bracket",
      stage: "printing",
      progress_percent: 42,
      layer: "63/150",
      remaining_min: 37,
      finishes_at: "2026-12-21 20:37",
      speed: "standard",
      nozzle_c: { now: 219.6, target: 220 },
      bed_c: { now: 65, target: 65 },
      nozzle: "0.4 mm stainless steel",
      fans_percent: { part: 100 },
      light: "on",
    });
    expect(s.filaments).toEqual([
      { slot: "AMS 1 slot 1", type: "PLA", name: "PLA Basic", color: "#FFFFFF" },
      {
        slot: "AMS 1 slot 2",
        type: "PETG",
        name: "PETG HF",
        color: "#000000",
        remaining_percent: 55,
        active: true,
      },
    ]);
    expect(s.errors).toBeUndefined();
    expect(s.note).toBeUndefined();
  });

  it("summarizes an idle printer with the external spool and an HMS code", () => {
    const s = summarizeReport(IDLE_REPORT, true, NOW);
    expect(s.state).toBe("FINISH");
    expect(s.last_job).toBe("cube");
    expect(s.job).toBeUndefined();
    expect(s.progress_percent).toBeUndefined();
    expect(s.fans_percent).toBeUndefined();
    expect(s.note).toMatch(/no full report/);
    expect(s.filaments).toEqual([{ slot: "external spool", type: "PETG", color: "#FF6A13" }]);
    expect(s.errors).toEqual(["HMS 0300-0100-0001-0004"]);
  });

  it("counts the external spool next to an AMS only while it is in use", () => {
    const report = { ...PRINTING_REPORT, vt_tray: { id: "254", tray_type: "TPU" } };
    expect(externalSpool(report)).toBeUndefined();
    expect(externalSpool({ ...report, ams: { ...report.ams, tray_now: "254" } })?.tray_type).toBe("TPU");
    expect(externalSpool({ vt_tray: { tray_type: "PLA" } })?.id).toBe("254");
  });

  it("formats error codes and one line per printer", () => {
    expect(code8(0x0300_0100)).toBe("0300-0100");
    expect(
      statusLine("a1", summarizeReport({ ...PRINTING_REPORT, print_error: 0x0500_4003 }, false, NOW)),
    ).toBe(
      'a1: RUNNING, "bracket", 42 %, layer 63/150, 37 min left (done ~2026-12-21 20:37), nozzle 219.6/220 °C, bed 65/65 °C, errors: print error 0500-4003',
    );
  });

  it("reports chamber temperature only when the printer has a sensor", () => {
    expect(summarizeReport({ gcode_state: "IDLE", chamber_temper: 0 }, false).chamber_c).toBeUndefined();
    expect(summarizeReport({ gcode_state: "IDLE", chamber_temper: 31.27 }, false).chamber_c).toBe(31.3);
  });
});

describe("slicingFacts", () => {
  it("takes the nozzle and the active spool's filament", () => {
    expect(slicingFacts(PRINTING_REPORT)).toEqual({
      nozzle: 0.4,
      nozzleType: "stainless_steel",
      loadedFilamentId: "GFG02",
    });
  });
  it("takes the only spool when none is active", () => {
    expect(slicingFacts(IDLE_REPORT)).toEqual({
      nozzle: 0.6,
      nozzleType: "hardened_steel",
      loadedFilamentId: "GFG99",
    });
  });
  it("leaves the filament open with several spools and none active", () => {
    const report = { ...PRINTING_REPORT, ams: { ...PRINTING_REPORT.ams, tray_now: "255" } };
    expect(slicingFacts(report).loadedFilamentId).toBeUndefined();
  });
});
