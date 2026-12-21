import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { summarizeReport } from "../../src/printer/status.js";
import { HmsTexts } from "../../src/studio/hms.js";

let dir: string;
let location: { systemPresets: string; userPresets: string };
const file = (hms: Record<string, string>, print: Record<string, string> = {}) => {
  const list = (o: Record<string, string>) => Object.entries(o).map(([ecode, intro]) => ({ ecode, intro }));
  return JSON.stringify({ data: { device_hms: { en: list(hms) }, device_error: { en: list(print) } } });
};
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "bambulab-mcp-v2-"));
  location = {
    systemPresets: path.join(dir, "res", "profiles", "BBL"),
    userPresets: path.join(dir, "data", "user"),
  };
  await mkdir(path.join(dir, "res", "hms"), { recursive: true });
  await mkdir(path.join(dir, "data", "hms", "cloud"), { recursive: true });
});
afterEach(() => rm(dir, { recursive: true, force: true }));

it("explains codes from Bambu Studio's files, downloaded ones first", async () => {
  await writeFile(
    path.join(dir, "res", "hms", "hms_en_039.json"),
    file({ "0300010000010007": "Old text", "0C00020000010001": "The camera is dirty." }),
  );
  await writeFile(
    path.join(dir, "data", "hms", "cloud", "hms_en_039.json"),
    file(
      { "0300010000010007": "The heatbed  temperature\nis abnormal." },
      { "05004003": "Cannot read the file." },
    ),
  );
  const explain = new HmsTexts(location).forSerial("039ABC");
  const report = {
    gcode_state: "FAILED",
    print_error: 0x05004003,
    hms: [
      { attr: 0x03000100, code: 0x00010007 },
      { attr: 0x0c000200, code: 0x00010001 },
      { attr: 1, code: 1 },
    ],
  };
  expect(summarizeReport(report, false, new Date(), explain).errors).toEqual([
    "print error 0500-4003: Cannot read the file.",
    "HMS 0300-0100-0001-0007: The heatbed temperature is abnormal.",
    "HMS 0C00-0200-0001-0001: The camera is dirty.",
    "HMS 0000-0001-0000-0001",
  ]);
});

it("falls back to the bare code without files, with broken ones and for odd serials", async () => {
  await writeFile(path.join(dir, "res", "hms", "hms_en_030.json"), "{ not json");
  const texts = new HmsTexts(location);
  for (const serial of ["030XYZ", "039XYZ", "../x", ""])
    expect(texts.forSerial(serial)("hms", "0300010000010007")).toBeUndefined();
});
