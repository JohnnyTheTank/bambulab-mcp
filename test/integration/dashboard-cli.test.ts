import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli.js";
import { DASHBOARD_URI } from "../../src/tools/util.js";
import { fakePrinters, IDLE_REPORT, PRINTERS, PRINTING_REPORT } from "../fakes.js";
import { type Connected, connect, type TestEnv, testEnv } from "../helpers.js";

let t: TestEnv;
let c: Connected | undefined;
afterEach(async () => {
  await c?.close();
  c = undefined;
  await t?.cleanup();
});

describe("dashboard", () => {
  it("links printer_status and show_dashboard to the dashboard page", async () => {
    t = await testEnv();
    c = await connect(t, { apps: true });
    const { tools } = await c.client.listTools();
    for (const name of ["printer_status", "show_dashboard"]) {
      const meta = tools.find((x) => x.name === name)!._meta as { ui?: { resourceUri?: string } };
      expect(meta?.ui?.resourceUri, name).toBe(DASHBOARD_URI);
    }
    const r = await c.call("show_dashboard");
    expect(r.text).toMatch(/^Printer dashboard opened\.\na1: RUNNING/);
    expect((r.data!.printers as unknown[]).length).toBe(3);
  });

  it("serves one self-contained page", async () => {
    t = await testEnv();
    c = await connect(t, { apps: true });
    const res = await c.client.readResource({ uri: DASHBOARD_URI });
    const page = res.contents[0] as { text: string; mimeType: string };
    expect(page.mimeType).toBe("text/html;profile=mcp-app");
    expect(page.text).toMatch(/^<!doctype html>/);
    expect(page.text).not.toContain("/*__DASHBOARD_SCRIPT__*/");
    expect(page.text).not.toMatch(/<script[^>]+src=/);
  }, 60_000);
});

describe("cli", () => {
  it("prints version and help", async () => {
    t = await testEnv();
    const out: string[] = [];
    expect(await runCli(["--version"], { config: t.config, out: (s) => out.push(s) })).toBe(0);
    expect(await runCli(["--help"], { config: t.config, out: (s) => out.push(s) })).toBe(0);
    expect(out[0]).toBe(t.config.version);
    expect(out[1]).toMatch(/--init/);
    expect(await runCli([], { config: t.config })).toBeUndefined();
  });

  it("--check probes the printers and fails when one is off", async () => {
    t = await testEnv();
    const out: string[] = [];
    const code = await runCli(["--check"], {
      config: t.config,
      out: (s) => out.push(s),
      printers: fakePrinters({ a1: PRINTING_REPORT, a1mini: IDLE_REPORT }).client,
      setup: { locate: async () => t.studio, ffmpegVersion: async () => "7.1" },
    });
    expect(code).toBe(1);
    expect(out[0]).toMatch(/x1c: no answer/);
    expect(out[0]).toMatch(/ffmpeg 7.1 \(ffmpeg\) for the RTSP cameras of x1c/);
  });

  it("--init adds a printer with a connection test and a private file", async () => {
    t = await testEnv();
    const answers = ["a1new", "a1", "192.0.2.20", "SER", "CODE", "spare A1", "high temp plate"];
    const out: string[] = [];
    const code = await runCli(["--init"], {
      config: t.config,
      out: (s) => out.push(s),
      ask: async () => answers.shift() ?? "",
      printers: fakePrinters({ a1new: PRINTING_REPORT }).client,
    });
    expect(code).toBe(0);
    const list = JSON.parse(await readFile(t.printersFile, "utf8"));
    expect(Object.keys(list)).toEqual(["a1", "a1mini", "x1c", "a1new"]);
    expect(list.a1new).toEqual({
      host: "192.0.2.20",
      serial: "SER",
      access_code: "CODE",
      model: "A1",
      note: "spare A1",
      plate: "High Temp Plate",
      nozzle_mm: 0.4,
    });
    if (process.platform !== "win32") expect((await stat(t.printersFile)).mode & 0o777).toBe(0o600);
    expect(out.join("\n")).toMatch(/a1new answers: state RUNNING, 0.4 mm nozzle/);
  });

  it("--init offers the printers on the network and makes a found one prove itself", async () => {
    t = await testEnv();
    const fake = fakePrinters({ garage: IDLE_REPORT });
    fake.announced.push(
      { serial: PRINTERS.a1.serial, host: "192.168.1.50", model: "A1" },
      { serial: "0390NEWSERIAL", host: "192.168.1.88", model: "P1S", name: "Garage" },
    );
    const asked: string[] = [];
    const strict: unknown[] = [];
    const report = fake.client.report;
    fake.client.report = async (p, o) => {
      strict.push(p.strictTls);
      return report(p, o);
    };
    const answers = ["garage", "2", "1", "CODE", "", ""];
    const out: string[] = [];
    const code = await runCli(["--init"], {
      config: t.config,
      out: (s) => out.push(s),
      ask: async (q) => {
        asked.push(q);
        return answers.shift() ?? "";
      },
      printers: fake.client,
    });
    expect(code).toBe(0);
    expect(out.join("\n")).toMatch(/ {2}1\) P1S, "Garage", 192\.168\.1\.88, serial 0390NEWSERIAL/);
    expect(out.join("\n")).toMatch(/enter a number from 1 to 1/);
    expect(asked.join()).not.toMatch(/IP address|Serial number|Model/);
    expect(strict).toEqual([true]);
    const list = JSON.parse(await readFile(t.printersFile, "utf8"));
    expect(list.garage).toEqual({
      host: "192.168.1.88",
      serial: "0390NEWSERIAL",
      access_code: "CODE",
      model: "P1S",
      nozzle_mm: 0.6,
    });
  });

  it("--init keeps the list when the printer does not answer and the user declines", async () => {
    t = await testEnv();
    const before = await readFile(t.printersFile, "utf8");
    const answers = ["new", "P1S", "192.0.2.30", "S", "C", "", "", "n"];
    const code = await runCli(["--add-printer"], {
      config: t.config,
      out: () => undefined,
      ask: async () => answers.shift() ?? "",
      printers: fakePrinters({}).client,
    });
    expect(code).toBe(1);
    expect(await readFile(t.printersFile, "utf8")).toBe(before);
    expect(path.basename(t.printersFile)).toBe("printers.json");
  });
});
