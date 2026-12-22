import { describe, expect, it } from "vitest";
import {
  code8,
  externalSpool,
  loadedSpools,
  STAGES,
  slicingFacts,
  statusLine,
  summarizeReport,
} from "../../src/printer/status.js";
import { CALIBRATION_REPORT, IDLE_REPORT, PRINTING_REPORT } from "../fakes.js";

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
    // The A1 series sends a constant 5.
    expect(summarizeReport({ gcode_state: "IDLE", chamber_temper: 5 }, false).chamber_c).toBeUndefined();
    expect(summarizeReport({ gcode_state: "IDLE", chamber_temper: 31.27 }, false).chamber_c).toBe(31.3);
  });

  it("calls a calibration a calibration, without the time that does not count down", () => {
    const s = summarizeReport(CALIBRATION_REPORT, false, NOW);
    expect(s).toMatchObject({
      job: "calibration",
      stage: "motor noise cancellation",
      calibration: { step: 2, steps: 6 },
    });
    expect(s.remaining_min).toBeUndefined();
    expect(s.finishes_at).toBeUndefined();
    expect(statusLine("a1", s)).toMatch(/^a1: RUNNING, calibrating itself, step 2 of 6, motor noise/);
    const done = summarizeReport({ ...CALIBRATION_REPORT, gcode_state: "FINISH" }, false, NOW);
    expect(done.calibration).toBeUndefined();
    expect(done.last_job).toBe("calibration");
  });

  it("knows every stage Bambu Studio has", () => {
    expect(Array.from({ length: 78 }, (_, i) => STAGES[i]).every(Boolean)).toBe(true);
    expect(STAGES[3]).toBe("vibration compensation");
  });

  it("keeps messages about the software apart from errors", () => {
    const s = summarizeReport(
      {
        ...CALIBRATION_REPORT,
        hms: [...(CALIBRATION_REPORT.hms ?? []), { attr: 0x03000100, code: 0x00010004 }],
      },
      false,
      NOW,
    );
    expect(s.errors).toEqual(["HMS 0300-0100-0001-0004"]);
    expect(s.notices).toEqual(["HMS 0500-0500-0001-0031"]);
  });

  it("does not take transparent filament for black, and tells the grams left", () => {
    expect(summarizeReport(CALIBRATION_REPORT, false, NOW).filaments).toEqual([
      {
        slot: "AMS 1 slot 1",
        type: "PLA",
        name: "PLA Basic",
        color: "#000000",
        remaining_percent: 26,
        remaining_g: 260,
      },
      {
        slot: "AMS 1 slot 3",
        type: "PLA-S",
        name: "Support for PLA",
        color: "transparent",
        remaining_percent: 81,
        remaining_g: 405,
      },
    ]);
    expect(loadedSpools(CALIBRATION_REPORT)[1]).toMatchObject({
      color: "#FFFFFF",
      transparent: true,
      remaining_g: 405,
    });
    // Without a tag the printer does not measure, and an unknown weight gives no grams.
    expect(loadedSpools(PRINTING_REPORT).map((s) => s.remaining_g)).toEqual([undefined, undefined]);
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
