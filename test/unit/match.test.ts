import { describe, expect, it } from "vitest";
import { machineProblems, planSlots, sameGcode, spoolNotes } from "../../src/printer/match.js";
import {
  amsStatus,
  hotends,
  loadedSpools,
  slicingFacts,
  slotId,
  slotName,
} from "../../src/printer/status.js";
import { CALIBRATION_REPORT } from "../fakes.js";

describe("machineProblems", () => {
  it("compares model and nozzle and accepts printers with the same G-code", () => {
    const file = { printer_model: "Bambu Lab X1 Carbon", nozzle_mm: 0.4 };
    expect(machineProblems(file, { name: "p", model: "P1S" }, 0.4)).toEqual({ problems: [], unknown: [] });
    expect(machineProblems(file, { name: "p", model: "A1" }, 0.6).problems).toHaveLength(2);
    expect(sameGcode("A1", "A1 mini")).toBe(false);
  });
  it("says what could not be compared", () => {
    expect(machineProblems({}, { name: "p", model: "A1" }, 0.4).unknown).toHaveLength(2);
    expect(
      machineProblems({ printer: "Bambu Lab A1 0.4 nozzle", nozzle_mm: 0.4 }, { name: "p" }).unknown[0],
    ).toMatch(/no "model"/);
  });
});

describe("slots", () => {
  const tray = (id: string, type: string, idx = "", color = "FFFFFFFF") => ({
    id,
    tray_type: type,
    tray_info_idx: idx,
    tray_color: color,
  });
  const report = {
    ams: {
      tray_now: "128",
      ams: [
        {
          id: "0",
          temp: "0.0",
          humidity: "5",
          tray: [tray("0", "PLA-S", "GFS02"), tray("1", "PLA", "GFA00")],
        },
        {
          id: "1",
          temp: "24.6",
          humidity: "4",
          humidity_raw: "31",
          tray: [tray("0", "PLA", "GFA01", "000000FF")],
        },
        { id: "128", temp: "45.12", humidity: "5", tray: [tray("0", "PA-CF", "GFN03")] },
      ],
    },
  };

  it("numbers slots across units, the AMS HT by its own id", () => {
    expect(loadedSpools(report).map((s) => s.id)).toEqual([0, 1, 4, 128]);
    expect([slotId("1", "2"), slotId("129", "0")]).toEqual([6, 129]);
    expect([slotName(6), slotName(128), slotName(254)]).toEqual([
      "AMS 2 slot 3",
      "AMS HT 1",
      "external spool",
    ]);
    expect(slicingFacts(report).loadedFilamentId).toBe("GFN03");
  });

  it("reads humidity and temperature, not for the AMS lite", () => {
    expect(amsStatus(report)).toEqual([
      { unit: "AMS 2", humidity_percent: 31, humidity_level: 4, temp_c: 24.6 },
      { unit: "AMS HT 1", humidity_level: 5, temp_c: 45.1 },
    ]);
  });

  it("matches the same Bambu filament although the material is named differently", () => {
    const plan = planSlots([{ id: 1, type: "PLA", tray_info_idx: "GFS02" }], report, { useAms: true });
    expect(plan.mapping).toEqual([0]);
  });

  it("gives two filaments of one material two slots", () => {
    const f = (id: number, color: string) => ({ id, type: "PLA", color });
    expect(planSlots([f(1, "#111111"), f(2, "#222222")], report, { useAms: true }).mapping).toEqual([4, 1]);
  });

  it("matches the closest colours first, whatever the order in the file", () => {
    const slots = [tray("0", "PLA", "GFA01", "FFFFFFFF"), tray("1", "PLA", "GFA00", "000000FF")];
    const f = (id: number, color: string) => ({ id, type: "PLA", color, tray_info_idx: "GFA00" });
    const plan = planSlots(
      [f(1, "#C0C0C0"), f(2, "#FFFFFF")],
      { ams: { ams: [{ id: "0", tray: slots }] } },
      { useAms: true },
    );
    expect(plan.mapping).toEqual([1, 0]);
    expect(plan.uses[0]).toBe("PLA #C0C0C0 from AMS 1 slot 2 (PLA #000000)");
  });

  it("takes a transparent spool neither for black nor before a white one", () => {
    const slots = [tray("0", "PLA", "", "00000000"), tray("1", "PLA", "", "202020FF"), tray("2", "PLA")];
    const plan = (color: string) =>
      planSlots(
        [{ id: 1, type: "PLA", color }],
        { ams: { ams: [{ id: "0", tray: slots }] } },
        { useAms: true },
      ).mapping;
    expect(plan("#000000")).toEqual([1]);
    expect(plan("#FFFFFF")).toEqual([2]);
  });

  it("tells when a measured spool holds too little, for all filaments it feeds together", () => {
    const f = (id: number, used_g: number) => ({ id, type: "PLA", used_g });
    // Slot 1 holds about 260 g.
    expect(spoolNotes([f(1, 240)], [0], CALIBRATION_REPORT)).toEqual([]);
    expect(spoolNotes([f(1, 255.04)], [0], CALIBRATION_REPORT)).toEqual([
      "AMS 1 slot 1 (PLA #000000) holds about 260 g and the print needs 255 g: it may run out.",
    ]);
    expect(spoolNotes([f(1, 200), f(2, 90)], [0, 0], CALIBRATION_REPORT)[0]).toMatch(
      /needs 290 g: it will probably run out\.$/,
    );
    expect(spoolNotes([f(1, 999)], [254], CALIBRATION_REPORT)).toEqual([]);
    const ams = CALIBRATION_REPORT.ams!.ams![0]!;
    const twin = { ...ams.tray![0]!, id: "3", tag_uid: "0000000000000000" };
    const report = { ams: { ams: [{ ...ams, tray: [...ams.tray!.slice(0, 3), twin] }] } };
    expect(spoolNotes([f(1, 300)], [0], report)[0]).toMatch(/auto refill .* goes on from AMS 1 slot 4/);
  });

  it("does not print several filaments from the external spool", () => {
    const plan = planSlots([{ id: 1 }, { id: 2 }], {}, { useAms: false });
    expect(plan.blocked[0]).toMatch(/holds only one/);
  });
});

describe("two hotends", () => {
  it("reads both nozzles", () => {
    const device = {
      extruder: {
        info: [
          { id: 0, temp: (220 << 16) | 218 },
          { id: 1, temp: 31 },
        ],
        state: 0x12,
      },
      nozzle: {
        info: [
          { id: 0, diameter: 0.4 },
          { id: 1, diameter: 0.6 },
        ],
      },
    };
    expect(hotends({ device })).toEqual([
      { side: "right", diameter_mm: 0.4, temp_c: { now: 218, target: 220 } },
      { side: "left", diameter_mm: 0.6, temp_c: { now: 31, target: 0 }, active: true },
    ]);
    expect(slicingFacts({ device })).toMatchObject({ nozzle: 0.4, mixedNozzles: [0.4, 0.6] });
  });
});
