import { readFile, writeFile } from "node:fs/promises";
import { afterEach, beforeEach, expect, it } from "vitest";
import { type Connected, connect, type TestEnv, testEnv } from "../helpers.js";

let t: TestEnv;
let c: Connected;
beforeEach(async () => {
  t = await testEnv();
  c = await connect(t);
});
afterEach(async () => {
  await c.close();
  await t.cleanup();
});
const record = (args: Record<string, unknown>) =>
  c.call("record_learning", { category: "slicing", reason: "it came off the plate", ...args });

it("records, shows per printer, refines and forgets", async () => {
  expect(t.config.learningsFile.startsWith(t.dir)).toBe(true);
  const text = "Slice tall PETG parts with a 5 mm outer brim.";
  expect((await record({ text, printer: "a1", filament: "PETG" })).text).toMatch(/^Saved learning #1/);
  expect((await record({ text, printer: "a1" })).text).toMatch(/already recorded as learning #1/);
  expect((await record({ text, printer: "nope" })).text).toMatch(/Unknown printer/);
  expect((await c.call("list_presets", { printer: "a1" })).text).toMatch(
    /Slicing:\n- #1 Slice tall PETG parts with a 5 mm outer brim\. \(a1, PETG\)/,
  );
  expect((await c.call("list_presets", { printer: "a1mini" })).text).not.toMatch(/Learnings/);
  await record({ text: "Use an 8 mm brim for tall PETG parts.", replaces: 1 });
  expect((await c.call("list_presets", { printer: "a1mini" })).text).toMatch(/#2 Use an 8 mm brim/);
  await c.call("forget_learning", { id: 2 });
  expect((await c.call("list_learnings")).text).toMatch(/No active learnings/);
  expect((await c.call("list_learnings", { include_forgotten: true })).text).toMatch(/replaced by #2/);
});

it("keeps every learning when calls overlap", async () => {
  await Promise.all(Array.from({ length: 10 }, (_, i) => record({ text: `Lesson number ${i}` })));
  const { learnings } = JSON.parse(await readFile(t.config.learningsFile, "utf8"));
  expect(learnings.map((l: { id: number }) => l.id)).toEqual(Array.from({ length: 10 }, (_, i) => i + 1));
});

it("never writes over a file it cannot read, and slicing goes on", async () => {
  await record({ text: "x" });
  await writeFile(t.config.learningsFile, "{ broken");
  expect((await record({ text: "y" })).text).toMatch(/not valid JSON.*nothing was changed/);
  expect(await readFile(t.config.learningsFile, "utf8")).toBe("{ broken");
  const presets = await c.call("list_presets", { printer: "a1" });
  expect(presets.isError).toBe(false);
  expect(presets.text).toMatch(/Learnings could not be read/);
});
