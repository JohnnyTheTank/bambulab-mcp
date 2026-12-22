/** The printer protocols over real TLS sockets, against a fake printer on this computer. */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { explainPrinterError } from "../../src/errors.js";
import { cameraAuth, fetchFramePort6000 } from "../../src/printer/camera.js";
import { deleteFile, downloadFile, fileInfo, listFiles, uploadFile } from "../../src/printer/ftps.js";
import {
  CommandRefusedError,
  ConnectionLostError,
  fetchReport,
  setLight,
  startPrint,
  watchReports,
} from "../../src/printer/mqtt.js";
import type { RawReport } from "../../src/printer/status.js";
import { CODE, type FakeDevice, fakeDevice, fullReport, hasOpenssl, selfSigned } from "../fake-printer.js";

const T = { timeoutMs: 5000 };
const isPushall = (m: { pushing?: { command?: unknown } }) => m.pushing?.command === "pushall";

describe.skipIf(!hasOpenssl)("printer protocols", () => {
  let tls: { key: string; cert: string };
  let dir: string;
  const devices: FakeDevice[] = [];
  /** Every test has its own printer, so they can run side by side. */
  const plugIn = async () => {
    const device = await fakeDevice(tls);
    devices.push(device);
    return device;
  };
  beforeAll(async () => {
    tls = selfSigned();
    dir = await mkdtemp(path.join(os.tmpdir(), "bambulab-mcp-v2-protocol-"));
  });
  afterAll(async () => {
    await Promise.all(devices.map((d) => d.close()));
    await rm(dir, { recursive: true, force: true });
  });
  const wrongCode = (d: FakeDevice) => ({ ...d.printer, access_code: "WRONGCODE" });

  describe.concurrent("MQTT", () => {
    it("merges partial reports until a full one is there", async () => {
      const d = await plugIn();
      d.onRequest = (m, send) => {
        if (!isPushall(m)) return;
        send({ print: { nozzle_temper: 215 } });
        send({ print: fullReport({ mc_percent: 42 }) });
      };
      const { report, partial } = await fetchReport(d.printer, T);
      expect(partial).toBe(false);
      expect(report).toMatchObject({ nozzle_temper: 215, mc_percent: 42, gcode_state: "RUNNING" });
    });

    it("returns what it has when the full report does not come", async () => {
      const d = await plugIn();
      d.onRequest = (_, send) => send({ print: { mc_percent: 7 } });
      expect(await fetchReport(d.printer, { timeoutMs: 800 })).toEqual({
        report: { mc_percent: 7 },
        partial: true,
      });
      d.onRequest = () => undefined;
      await expect(fetchReport(d.printer, { timeoutMs: 800 })).rejects.toThrow(/sent no report/);
    });

    it("explains a wrong access code without naming it", async () => {
      const d = await plugIn();
      const printer = wrongCode(d);
      const error = await fetchReport(printer, T).catch((e) => e);
      const text = explainPrinterError("fake", printer, "/list.json", error);
      expect(text).toMatch(/rejected the access code/);
      expect(text).not.toContain("WRONGCODE");
      expect(d.requests).toEqual([]);
    });

    it("stops at once when the call is cancelled", async () => {
      const d = await plugIn();
      const stop = new AbortController();
      d.onRequest = () => stop.abort();
      await expect(fetchReport(d.printer, { ...T, signal: stop.signal })).rejects.toThrow(/cancelled/);
    });

    it("tells a confirmed, a refused and an unanswered command apart", async () => {
      const d = await plugIn();
      d.onRequest = (m, send) => {
        // The answer to another command does not count.
        send({ system: { ...m.system, sequence_id: "1", result: "fail" } });
        send({ system: { ...m.system, result: "success" } });
      };
      expect(await setLight(d.printer, true, T)).toEqual({ confirmed: true });
      expect(d.requests[0]!.system).toMatchObject({
        command: "ledctrl",
        led_node: "chamber_light",
        led_mode: "on",
      });
      d.onRequest = (_, send) => send({ print: { lights_report: [{ node: "chamber_light", mode: "off" }] } });
      expect(await setLight(d.printer, false, T)).toEqual({ confirmed: true });
      d.onRequest = () => undefined;
      expect(await setLight(d.printer, false, { timeoutMs: 600 })).toEqual({ confirmed: false });
      d.onRequest = (m, send) => send({ print: { ...m.print, err_code: 0x05024007 } });
      const start = startPrint(
        d.printer,
        {
          file: "/part.gcode.3mf",
          plate: 1,
          useAms: false,
          timelapse: false,
          bedLeveling: true,
          flowCalibration: false,
          vibrationCalibration: false,
        },
        T,
      );
      await expect(start).rejects.toThrow(CommandRefusedError);
    });

    it("goes on watching after the connection broke", async () => {
      const d = await plugIn();
      const seen: unknown[] = [];
      d.onRequest = (_, send, socket) => {
        if (d.connections === 1) {
          send({ print: { gcode_state: "RUNNING", mc_percent: 50 } });
          setTimeout(() => socket.destroy(), 100);
        } else send({ print: { mc_percent: 51 } });
      };
      await watchReports(
        d.printer,
        (r: RawReport) => {
          seen.push([r.gcode_state, r.mc_percent]);
          return r.mc_percent === 51;
        },
        { timeoutMs: 20_000 },
      );
      expect(d.connections).toBe(2);
      // What was known before the break is still there.
      expect(seen).toEqual([
        ["RUNNING", 50],
        ["RUNNING", 51],
      ]);
    }, 25_000);

    it("gives up when the printer stays away", async () => {
      const d = await plugIn();
      d.onRequest = (_, send) => {
        send({ print: { mc_percent: 50 } });
        setTimeout(() => void d.unplug(), 100);
      };
      const watching = watchReports(d.printer, () => false, { timeoutMs: 30_000, goneAfterMs: 5000 });
      await expect(watching).rejects.toThrow(ConnectionLostError);
    }, 25_000);

    it("ends a watch when the time is up or the call is cancelled", async () => {
      const d = await plugIn();
      await watchReports(d.printer, () => false, { timeoutMs: 700 });
      const stop = new AbortController();
      d.onRequest = () => stop.abort();
      const watching = watchReports(d.printer, () => false, { timeoutMs: 20_000, signal: stop.signal });
      await expect(watching).rejects.toThrow(/cancelled/);
    });
  });

  describe.concurrent("camera port", () => {
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(5000, 7), Buffer.from([0xff, 0xd9])]);
    const frame = () => {
      const head = Buffer.alloc(16);
      head.writeUInt32LE(jpeg.length, 0);
      return Buffer.concat([head, jpeg]);
    };

    it("puts a frame together that comes in pieces", async () => {
      const d = await plugIn();
      d.onCamera = async (socket) => {
        const data = frame();
        for (const [from, to] of [
          [0, 9],
          [9, 700],
          [700, data.length],
        ]) {
          socket.write(data.subarray(from, to));
          await new Promise((r) => setTimeout(r, 30));
        }
      };
      expect((await fetchFramePort6000(d.printer, T)).equals(jpeg)).toBe(true);
      expect(cameraAuth(CODE)).toHaveLength(80);
    });

    it("explains a wrong code, a silent camera and a cancelled call", async () => {
      const d = await plugIn();
      await expect(fetchFramePort6000(wrongCode(d), T)).rejects.toThrow(/wrong access code/);
      await expect(fetchFramePort6000(d.printer, { timeoutMs: 500 })).rejects.toThrow(/timed out/);
      const stop = new AbortController();
      d.onCamera = () => stop.abort();
      await expect(fetchFramePort6000(d.printer, { ...T, signal: stop.signal })).rejects.toThrow(/cancelled/);
    });
  });

  describe("SD card", () => {
    let d: FakeDevice;
    beforeEach(async () => {
      d = await plugIn();
      d.card.set("/part.gcode.3mf", Buffer.alloc(3000, 1));
      d.card.set("/timelapse/video.mp4", Buffer.alloc(2048, 2));
      d.card.set("/other/note.txt", Buffer.from("hi"));
    });

    it("lists the top level and the usual folders", async () => {
      expect(await listFiles(d.printer, undefined, T)).toEqual({
        "/": [
          { folder: "other" },
          { folder: "timelapse" },
          { name: "part.gcode.3mf", size_kb: 3, modified: "2024-12-05" },
        ],
        "/timelapse": [{ name: "video.mp4", size_kb: 2, modified: "2024-12-05" }],
      });
      // The card ignores case.
      expect(await fileInfo(d.printer, "/PART.gcode.3mf", T)).toMatchObject({ size: 3000 });
      expect(await fileInfo(d.printer, "/none.3mf", T)).toBeUndefined();
      const printer = wrongCode(d);
      const error = await listFiles(printer, "/", T).catch((e) => e);
      expect(explainPrinterError("fake", printer, "/list.json", error)).toMatch(/rejected the access code/);
    });

    it("copies files both ways, tells the bytes and deletes", async () => {
      const local = path.join(dir, "in.bin");
      const content = Buffer.alloc(300_000, 5);
      await writeFile(local, content);
      let sent = 0;
      await uploadFile(d.printer, local, "/cache/in.bin", { ...T, onBytes: (n) => (sent = n) });
      expect(d.card.get("/cache/in.bin")!.equals(content)).toBe(true);
      expect(sent).toBe(content.length);
      const back = path.join(dir, "out.bin");
      let got = 0;
      await downloadFile(d.printer, "/cache/in.bin", back, { ...T, onBytes: (n) => (got = n) });
      expect((await readFile(back)).equals(content)).toBe(true);
      expect(got).toBe(content.length);
      await deleteFile(d.printer, "/cache/in.bin", T);
      expect(d.card.has("/cache/in.bin")).toBe(false);
      await expect(downloadFile(d.printer, "/cache/in.bin", back, T)).rejects.toThrow(/550/);
    });

    it("breaks off a transfer when the call is cancelled", async () => {
      d.stallAfter = 1000;
      const big = path.join(dir, "big.bin");
      await writeFile(big, Buffer.alloc(20_000_000, 3));
      const cancelled = async (run: (signal: AbortSignal) => Promise<void>) => {
        const stop = new AbortController();
        setTimeout(() => stop.abort(), 400);
        const began = Date.now();
        await expect(run(stop.signal)).rejects.toThrow(/cancelled/);
        expect(Date.now() - began).toBeLessThan(3000);
      };
      await cancelled((signal) =>
        downloadFile(d.printer, "/part.gcode.3mf", path.join(dir, "cut.bin"), { ...T, signal }),
      );
      await cancelled((signal) => uploadFile(d.printer, big, "/big.bin", { ...T, signal }));
      // What arrived stays on the card, which is why upload_file says so.
      expect(d.card.get("/big.bin")!.length).toBeGreaterThan(0);
    });
  });
});
