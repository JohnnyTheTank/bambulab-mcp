import { TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type PrintEvent, printEvent } from "../../src/printer/events.js";
import type { RawReport } from "../../src/printer/status.js";
import { CALIBRATION_REPORT, IDLE_REPORT, PRINTING_REPORT, type WatchStep } from "../fakes.js";
import { type Connected, connect, type TestEnv, testEnv } from "../helpers.js";

let t: TestEnv;
let c: Connected;
afterEach(async () => {
  await c?.close();
  await t?.cleanup();
});

async function wait(
  steps: WatchStep[],
  args: Record<string, unknown> = {},
  report: RawReport = PRINTING_REPORT,
) {
  t = await testEnv();
  c = await connect(t, { reports: { a1: report } });
  c.printers.watched.set("a1", steps);
  return c.call("wait_for_print", { printer: "a1", ...args });
}

describe("printEvent", () => {
  it("tells what happened", () => {
    const cases: [RawReport, PrintEvent | undefined][] = [
      [{}, undefined],
      [{ mc_percent: 99 }, undefined],
      [{ gcode_state: "FINISH" }, "finished"],
      [{ gcode_state: "FAILED", print_error: 1 }, "failed"],
      [{ gcode_state: "IDLE" }, "ended"],
      [{ gcode_state: "PAUSE" }, "paused"],
      [{ gcode_state: "SOMETHING_NEW" }, undefined],
      [{ hms: [{ attr: 1, code: 2 }] }, "error"],
      [{ print_error: 5 }, "error"],
    ];
    for (const [change, event] of cases)
      expect(printEvent(PRINTING_REPORT, { ...PRINTING_REPORT, ...change }), JSON.stringify(change)).toBe(
        event,
      );
  });

  it("goes on when the printer complains about the software, not about the print", () => {
    const notice = { attr: 0x05000500, code: 0x00010031 };
    const refused = { attr: 0x05000500, code: 0x00010007 };
    const real = { attr: 0x05000500, code: 0x00010001 };
    const now = (hms: object[]) => ({ ...PRINTING_REPORT, hms }) as typeof PRINTING_REPORT;
    expect(printEvent(PRINTING_REPORT, now([notice, refused]))).toBeUndefined();
    expect(printEvent(PRINTING_REPORT, now([notice, real]))).toBe("error");
    expect(printEvent(PRINTING_REPORT, now([notice]), { layer: 63 })).toBe("layer");
  });

  it("does not report an error twice, and no progress of the last print", () => {
    const start = { ...PRINTING_REPORT, hms: [{ attr: 1, code: 2 }] };
    expect(printEvent(start, start)).toBeUndefined();
    const preparing = { ...PRINTING_REPORT, gcode_state: "PREPARE", mc_percent: 100, layer_num: 150 };
    expect(printEvent(preparing, preparing, { percent: 50, layer: 2 })).toBeUndefined();
    expect(printEvent(start, start, { percent: 42 })).toBe("percent");
    expect(printEvent(start, start, { layer: 64 })).toBeUndefined();
    expect(printEvent(start, start, { layer: 63 })).toBe("layer");
  });
});

describe("wait_for_print", () => {
  it("returns when the print is finished", async () => {
    const r = await wait([{ mc_percent: 60 }, { mc_percent: 100 }, { gcode_state: "FINISH" }]);
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(/^a1: "bracket" is finished\.\na1: FINISH/);
    expect(r.data).toMatchObject({ printer: "a1", event: "finished", status: { state: "FINISH" } });
  });

  it("waits for a calibration too, and calls it that", async () => {
    const r = await wait([{ mc_percent: 90 }, { gcode_state: "FINISH" }], {}, CALIBRATION_REPORT);
    expect(r.text).toMatch(/^a1: the calibration is finished\./);
  });

  it("returns on a pause, with the error that came with it", async () => {
    const r = await wait([{ gcode_state: "PAUSE", print_error: 0x0300800a }, { gcode_state: "FINISH" }]);
    expect(r.data).toMatchObject({ event: "paused" });
    expect(r.text).toMatch(/waits for somebody[\s\S]*print error 0300_?-?800A/i);
  });

  it("returns at a layer, with a picture", async () => {
    const r = await wait([{ layer_num: 64 }, { layer_num: 65 }], { until_layer: 65, snapshot: true });
    expect(r.text).toMatch(/has reached layer 65/);
    expect(r.images).toHaveLength(1);
  });

  it("says when nothing happened in time", async () => {
    const r = await wait([{ mc_percent: 43 }, "time is up"]);
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ event: "still_printing", status: { progress_percent: 43 } });
    expect(r.text).toMatch(/Call wait_for_print again/);
  });

  it("does not claim an end when the printer is gone", async () => {
    const r = await wait([{ mc_percent: 50 }, new Error("gone")], { snapshot: true });
    expect(r.data).toMatchObject({ event: "connection_lost" });
    expect(r.data).not.toHaveProperty("status");
    expect(r.text).toMatch(/Whether "bracket" goes on is unknown/);
  });

  it("returns when nothing is printing, but gives a print that was just started a moment", async () => {
    const idle = await wait([], {}, IDLE_REPORT);
    expect(idle.data).toMatchObject({ event: "not_printing" });
    await c.close();
    await t.cleanup();
    const paused = await wait([], {}, { ...PRINTING_REPORT, gcode_state: "PAUSE" });
    expect(paused.data).toMatchObject({ event: "paused" });
    await c.close();
    await t.cleanup();
    const started = await wait([{ gcode_state: "PREPARE", subtask_name: "hook" }], {}, IDLE_REPORT);
    expect(started.data).toMatchObject({ event: "still_printing" });
    expect(started.text).toMatch(/"hook" is still running/);
    expect(c.printers.calls.every((x) => ["report", "watch"].includes(x.method))).toBe(true);
  });

  it("reports progress to clients that ask for it, and errors like every tool", async () => {
    t = await testEnv();
    c = await connect(t);
    c.printers.watched.set("a1", [
      { mc_percent: 43 },
      { mc_percent: 43 },
      { mc_percent: 44 },
      { gcode_state: "FINISH" },
    ]);
    const seen: number[] = [];
    await c.client.callTool(
      { name: "wait_for_print", arguments: { printer: "a1" } },
      { onprogress: (p) => seen.push(p.progress) },
    );
    expect(seen).toEqual([42, 43, 44]);
    const off = await c.call("wait_for_print", { printer: "x1c" });
    expect(off.isError).toBe(true);
    expect(off.text).toMatch(/x1c: no answer/);
  });
});

describe("wait_for_print as a background task", () => {
  const args = { name: "wait_for_print", arguments: { printer: "a1" } as Record<string, unknown> };
  let tasks: TasksClientExtension;
  async function start(steps: WatchStep[], report: RawReport = PRINTING_REPORT, more = {}) {
    tasks = new TasksClientExtension();
    t = await testEnv();
    c = await connect(t, { modern: true, tasks, reports: { a1: report } });
    c.printers.watched.set("a1", steps);
    const outcome = await tasks.callTool({ ...args, arguments: { ...args.arguments, ...more } });
    if (outcome.kind !== "task") throw new Error(`no task: ${JSON.stringify(outcome.result)}`);
    return outcome.task.taskId;
  }
  /** A step of the fake printer that lasts until the test lets go. */
  function gate() {
    let open = () => {};
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { step: () => opened, open: () => open() };
  }

  it("answers at once, tells how far the print is and has the result in the end", async () => {
    const { step, open } = gate();
    const id = await start([{ mc_percent: 60 }, step, { gcode_state: "FINISH" }]);
    await vi.waitFor(async () => {
      expect(await tasks.get(id)).toMatchObject({
        status: "working",
        statusMessage: expect.stringMatching(/^a1: 60 %, layer \d+\/\d+$/),
      });
    });
    open();
    const done = await tasks.waitFor(id, { pollIntervalMs: 10 });
    expect(done).toMatchObject({
      status: "completed",
      result: { structuredContent: { event: "finished", printer: "a1" } },
    });
    // A whole print fits, and a short break of the network does not end it.
    const watch = c.printers.calls.find((x) => x.method === "watch")!.args[0] as Record<string, number>;
    expect(watch.timeoutMs! / 3_600_000).toBeCloseTo(24, 1);
    expect(watch.goneAfterMs).toBe(600_000);
  });

  it("keeps to max_minutes when it is given", async () => {
    const id = await start(["time is up"], PRINTING_REPORT, { max_minutes: 10 });
    const done = await tasks.waitFor(id, { pollIntervalMs: 10 });
    expect(done).toMatchObject({ result: { structuredContent: { event: "still_printing" } } });
    const watch = c.printers.calls.find((x) => x.method === "watch")!.args[0] as Record<string, number>;
    expect(watch.timeoutMs! / 60_000).toBeCloseTo(10, 1);
  });

  it("lets go of the printer when the task is cancelled", async () => {
    const id = await start(["silence"]);
    await tasks.cancel(id);
    await vi.waitFor(() => expect(c.printers.calls.at(-1)!.method).toBe("watch ended"));
    expect(await tasks.get(id)).toMatchObject({ status: "cancelled" });
  });

  it("lets go of the printer when the client disconnects", async () => {
    await start(["silence"]);
    await c.client.close();
    await vi.waitFor(() => expect(c.printers.calls.at(-1)!.method).toBe("watch ended"));
  });

  it("answers directly when the printer cannot be reached", async () => {
    await start(["time is up"]);
    const off = await tasks.callTool({ ...args, arguments: { printer: "x1c" } });
    expect(off).toMatchObject({ kind: "result", result: { isError: true } });
  });

  it("waits in the call for clients that cannot follow tasks", async () => {
    t = await testEnv();
    c = await connect(t, { modern: true, reports: { a1: PRINTING_REPORT } });
    c.printers.watched.set("a1", [{ gcode_state: "FINISH" }]);
    expect(c.client.getServerCapabilities()?.extensions).toHaveProperty("io.modelcontextprotocol/tasks");
    expect((await c.call("wait_for_print", { printer: "a1" })).data).toMatchObject({ event: "finished" });
  });
});
