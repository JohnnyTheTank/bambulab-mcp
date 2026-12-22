import { describe, expect, it } from "vitest";
import { explainPrinterError, redact } from "../../src/errors.js";
import { cameraAuth, ffmpegArgs, parseFrame, rtspUrl } from "../../src/printer/camera.js";
import { checkRemotePath, describeEntries, listDate, MAX_FILES_PER_FOLDER } from "../../src/printer/ftps.js";
import { CommandRefusedError, readAnswer } from "../../src/printer/mqtt.js";

describe("camera", () => {
  it("builds the 80-byte login", () => {
    const auth = cameraAuth("12345678");
    expect(auth.length).toBe(80);
    expect(auth.readUInt32LE(0)).toBe(0x40);
    expect(auth.readUInt32LE(4)).toBe(0x3000);
    expect(auth.subarray(16, 20).toString("ascii")).toBe("bblp");
    expect(auth.subarray(48, 56).toString("ascii")).toBe("12345678");
  });

  it("parses a frame", () => {
    const jpeg = Buffer.from([0xff, 0xd8, 1, 2, 3]);
    const header = Buffer.alloc(16);
    header.writeUInt32LE(jpeg.length, 0);
    const frame = Buffer.concat([header, jpeg]);
    expect(parseFrame(frame.subarray(0, 10))).toEqual({ need: true });
    expect(parseFrame(frame.subarray(0, 18))).toEqual({ need: true });
    expect(parseFrame(frame)).toEqual({ jpeg });
    const bad = Buffer.concat([header, Buffer.from([0, 0, 1, 2, 3])]);
    expect(parseFrame(bad)).toEqual({ error: expect.stringMatching(/not a JPEG/) });
    expect(parseFrame(Buffer.alloc(16))).toEqual({ error: expect.stringMatching(/access code/) });
  });

  it("calls ffmpeg with an argument array and keeps the code out of messages", () => {
    const url = rtspUrl({ host: "192.0.2.12", serial: "s", access_code: "ab@cd" });
    expect(url).toBe("rtsps://bblp:ab%40cd@192.0.2.12:322/streaming/live/1");
    expect(ffmpegArgs(url)).toContain(url);
    expect(ffmpegArgs(url).slice(-1)).toEqual(["pipe:1"]);
    expect(redact(`[rtsp] ${url}: 401 Unauthorized`)).toBe(
      "[rtsp] rtsps://bblp:***@192.0.2.12:322/streaming/live/1: 401 Unauthorized",
    );
    expect(redact("password SECRET wrong", ["SECRET"])).toBe("password *** wrong");
  });
});

describe("errors", () => {
  const p = { host: "192.0.2.10", access_code: "SECRET" };
  it("says what to do", () => {
    expect(
      explainPrinterError("a1", p, "/x/printers.json", new Error("Connection refused: Not authorized")),
    ).toMatch(/rejected the access code.*\/x\/printers\.json/);
    expect(explainPrinterError("a1", p, "/f", new Error("530 Login incorrect."))).toMatch(/access code/);
    expect(explainPrinterError("a1", p, "/f", new Error("550 No such file"))).toMatch(/no such file/);
    expect(explainPrinterError("a1", p, "/f", new Error("connect EHOSTUNREACH 192.0.2.10:8883"))).toMatch(
      /no answer from 192\.0\.2\.10/,
    );
    expect(explainPrinterError("a1", p, "/f", new Error("odd SECRET thing"))).toBe("a1: odd *** thing");
  });
});

describe("answers to commands", () => {
  it("knows a refusal without a result, as an A1 without Developer Mode sends it", () => {
    const refused = readAnswer({ command: "project_file", sequence_id: "1", err_code: 84033543 });
    expect(refused).toBeInstanceOf(CommandRefusedError);
    expect((refused as Error).message).toBe('the printer refused "project_file" (error 0502-4007)');
    const text = explainPrinterError("a1", { host: "192.0.2.10" }, "/f", refused);
    expect(text).toMatch(/nothing was done.*Developer Mode.*open_in_bambu_studio/);
  });

  it("takes only a stated success as success", () => {
    expect(readAnswer({ command: "pause", result: "success", reason: "" })).toBe(true);
    expect(readAnswer({ command: "pause", result: "SUCCESS", err_code: 0 })).toBe(true);
    expect(readAnswer({ command: "pause" })).toBeUndefined();
    const failed = readAnswer({ command: "pause", result: "fail", reason: "busy" });
    expect((failed as Error).message).toBe('the printer refused "pause" (busy)');
    expect(explainPrinterError("a1", { host: "h" }, "/f", failed)).toBe(
      'a1: the printer refused "pause" (busy)',
    );
  });
});

describe("SD card", () => {
  const now = new Date(2026, 11, 21, 12, 0);
  it("reads the printer's dates", () => {
    expect(listDate({ rawModifiedAt: "Dec 05 22:28" }, now).text).toBe("2026-12-05 22:28");
    // No year and in the future: last year.
    expect(listDate({ rawModifiedAt: "Dec 30 10:00" }, now).text).toBe("2025-12-30 10:00");
    expect(listDate({ rawModifiedAt: "Jan 02 2024" }, now).text).toBe("2024-01-02");
    expect(listDate({ rawModifiedAt: "yesterday" }, now)).toEqual({ time: 0, text: "yesterday" });
  });

  it("sorts folders by name and files newest first, with a limit", () => {
    const entries = [
      { name: "b", size: 2048, isDirectory: false, rawModifiedAt: "Dec 01 10:00" },
      { name: "z", size: 0, isDirectory: true, rawModifiedAt: "" },
      { name: "a", size: 0, isDirectory: true, rawModifiedAt: "" },
      { name: "c", size: 4096, isDirectory: false, rawModifiedAt: "Dec 20 10:00" },
    ];
    expect(describeEntries(entries, now)).toEqual([
      { folder: "a" },
      { folder: "z" },
      { name: "c", size_kb: 4, modified: "2026-12-20 10:00" },
      { name: "b", size_kb: 2, modified: "2026-12-01 10:00" },
    ]);
    const many = Array.from({ length: MAX_FILES_PER_FOLDER + 5 }, (_, i) => ({
      name: `f${i}`,
      size: 1,
      isDirectory: false,
      rawModifiedAt: "Dec 01 10:00",
    }));
    expect(describeEntries(many, now).at(-1)).toEqual({ note: "5 more entries not shown" });
  });

  it("refuses paths outside the card", () => {
    expect(checkRemotePath("/cache//a.gcode.3mf")).toBe("/cache/a.gcode.3mf");
    expect(() => checkRemotePath("cache")).toThrow(/Start the path with \//);
    expect(() => checkRemotePath("/cache/../x")).toThrow(/\.\./);
    expect(() => checkRemotePath("/a\0b")).toThrow();
  });
});
