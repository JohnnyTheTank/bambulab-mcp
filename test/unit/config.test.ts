import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expandHome, flag, loadConfig, resolvePrintersFile } from "../../src/config.js";
import { UserError } from "../../src/errors.js";
import {
  cameraProtocol,
  describePrinters,
  getPrinter,
  loadPrinters,
  publicPrinter,
  studioModel,
} from "../../src/printers.js";
import { PRINTERS } from "../fakes.js";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "bambulab-home-"));
});
afterEach(() => rm(home, { recursive: true, force: true }));

describe("config", () => {
  it("has safe defaults", () => {
    const c = loadConfig({}, home);
    expect(c.allowControl).toBe(false);
    expect(c.allowPrint).toBe(false);
    expect(c.mqttTimeoutMs).toBe(10_000);
    expect(c.sliceTimeoutMs).toBe(900_000);
    expect(c.printersFile).toBe(path.join(home, ".config", "bambulab-mcp-v2", "printers.json"));
    expect(c.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("reads flags, paths and timeouts", () => {
    const c = loadConfig(
      {
        BAMBU_ALLOW_CONTROL: "true",
        BAMBU_ALLOW_PRINT: "1",
        BAMBU_MQTT_TIMEOUT_MS: "5000",
        BAMBU_SLICE_TIMEOUT_MS: "nope",
        BAMBU_STUDIO_APP: "~/Apps/BambuStudio.app",
        BAMBU_FFMPEG_PATH: "/opt/ffmpeg",
      },
      home,
    );
    expect(c.allowControl).toBe(true);
    expect(c.allowPrint).toBe(true);
    expect(c.mqttTimeoutMs).toBe(5000);
    expect(c.sliceTimeoutMs).toBe(900_000);
    expect(c.studioPath).toBe(path.join(home, "Apps", "BambuStudio.app"));
    expect(c.ffmpegPath).toBe("/opt/ffmpeg");
  });

  it("prefers BAMBU_STUDIO_PATH over BAMBU_STUDIO_APP", () => {
    expect(loadConfig({ BAMBU_STUDIO_PATH: "/a", BAMBU_STUDIO_APP: "/b" }, home).studioPath).toBe(
      path.resolve("/a"),
    );
  });

  it("falls back to the printer list of bambu-status-mcp", async () => {
    const legacy = path.join(home, ".config", "bambu-status-mcp", "printers.json");
    await mkdir(path.dirname(legacy), { recursive: true });
    await writeFile(legacy, "{}");
    expect(resolvePrintersFile({}, home)).toEqual({ file: legacy, legacy: true });
    const current = path.join(home, ".config", "bambulab-mcp-v2", "printers.json");
    await mkdir(path.dirname(current), { recursive: true });
    await writeFile(current, "{}");
    expect(resolvePrintersFile({}, home)).toEqual({ file: current, legacy: false });
    expect(resolvePrintersFile({ BAMBU_PRINTERS_FILE: "~/p.json" }, home).file).toBe(
      path.join(home, "p.json"),
    );
  });

  it("parses flags and home paths", () => {
    expect(["1", "true", "YES", " on "].map(flag)).toEqual([true, true, true, true]);
    expect(["", "0", "false", undefined].map(flag)).toEqual([false, false, false, false]);
    expect(expandHome("~", "/h")).toBe("/h");
    expect(expandHome("/abs", "/h")).toBe("/abs");
  });
});

describe("printer list", () => {
  const write = async (data: unknown) => {
    const file = path.join(home, "printers.json");
    await writeFile(file, typeof data === "string" ? data : JSON.stringify(data));
    return { printersFile: file };
  };

  it("loads and validates", async () => {
    const cfg = await write(PRINTERS);
    const list = loadPrinters(cfg);
    expect(Object.keys(list)).toEqual(["a1", "a1mini", "x1c"]);
    expect(getPrinter(cfg, "a1").host).toBe("192.0.2.10");
    expect(() => getPrinter(cfg, "nope")).toThrow(/Unknown printer "nope". Configured: a1, a1mini, x1c/);
    expect(describePrinters(list)).toBe(
      '"a1" (A1, 0.4 mm nozzle, AMS lite); "a1mini" (A1 mini); "x1c" (X1C)',
    );
  });

  it("explains a missing, broken or wrong file", async () => {
    expect(() => loadPrinters({ printersFile: path.join(home, "none.json") })).toThrow(/--init/);
    expect(() => loadPrinters({ printersFile: "" })).toThrow(UserError);
    await expect(write("{ nope")).resolves.toBeDefined();
    expect(() => loadPrinters({ printersFile: path.join(home, "printers.json") })).toThrow(/not valid JSON/);
    const bad = await write({ A1: { host: "x", serial: "y", access_code: "z" } });
    expect(() => loadPrinters(bad)).toThrow(/a-z, 0-9/);
    const missing = await write({ a1: { host: "x" } });
    expect(() => loadPrinters(missing)).toThrow(/serial/);
    const plate = await write({ a1: { host: "x", serial: "y", access_code: "z", plate: "Glass" } });
    expect(() => loadPrinters(plate)).toThrow(/plate/);
    const empty = await write({});
    expect(() => loadPrinters(empty)).toThrow(/lists no printers/);
  });

  it("never shows the access code or serial", async () => {
    const list = loadPrinters(await write(PRINTERS));
    const shown = JSON.stringify(Object.values(list).map(publicPrinter));
    expect(shown).not.toContain("SECRET");
    expect(shown).not.toContain("SERIAL");
  });

  it("maps model names and camera protocols", () => {
    expect(studioModel("x1c")).toBe("X1 Carbon");
    expect(studioModel("Bambu Lab A1 Mini")).toBe("A1 mini");
    expect(studioModel("a1mini")).toBe("A1 mini");
    expect(studioModel("Something New")).toBe("Something New");
    expect(cameraProtocol({ model: "A1" })).toBe("port6000");
    expect(cameraProtocol({ model: "P1S" })).toBe("port6000");
    expect(cameraProtocol({ model: "X1C" })).toBe("rtsp");
    expect(cameraProtocol({ model: "H2D" })).toBe("rtsp");
    expect(cameraProtocol({ model: "P2S" })).toBe("rtsp");
    expect(cameraProtocol({ model: "A1", camera: "none" })).toBe("none");
    expect(cameraProtocol({})).toBe("port6000");
  });
});
