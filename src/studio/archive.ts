/**
 * 3MF files are ZIP archives. Read and rewritten with fflate in the server, so it works the same
 * on macOS, Windows and Linux without unzip or zip on PATH.
 */
import { readFile, rename, writeFile } from "node:fs/promises";
import { strFromU8, strToU8, type Unzipped, unzipSync, type ZippableFile, zipSync } from "fflate";

export async function readArchive(file: string, wanted?: (name: string) => boolean): Promise<Unzipped> {
  const data = new Uint8Array(await readFile(file));
  return unzipSync(data, wanted ? { filter: (f) => wanted(f.name) } : undefined);
}

/** One entry as bytes, or undefined when the archive has none by that name. */
export async function readEntry(file: string, name: string): Promise<Uint8Array | undefined> {
  return (await readArchive(file, (n) => n === name))[name];
}

/** One entry as text, or "" when it is missing. */
export async function readEntryText(file: string, name: string): Promise<string> {
  const bytes = await readEntry(file, name);
  return bytes ? strFromU8(bytes) : "";
}

/** Already compressed entries are stored; text and G-code are deflated. */
const levelFor = (name: string): 0 | 6 => (/\.(png|jpe?g|gif|webp)$/i.test(name) ? 0 : 6);

/**
 * Replaces or adds entries and writes the archive again (to a temporary file first, then renamed,
 * so a failure never leaves half a file). Every other entry is kept as it was.
 */
export async function patchArchive(
  file: string,
  updates: Record<string, string | Uint8Array>,
  out = file,
): Promise<void> {
  const entries = await readArchive(file);
  for (const [name, value] of Object.entries(updates)) {
    entries[name] = typeof value === "string" ? strToU8(value) : new Uint8Array(value);
  }
  const zippable: Record<string, ZippableFile> = {};
  for (const [name, data] of Object.entries(entries)) zippable[name] = [data, { level: levelFor(name) }];
  const tmp = `${out}.tmp-${process.pid}`;
  await writeFile(tmp, zipSync(zippable));
  await rename(tmp, out);
}

/** Builds a ZIP in memory; for tests and fakes. */
export function makeArchive(entries: Record<string, string | Uint8Array>): Uint8Array {
  const zippable: Record<string, ZippableFile> = {};
  for (const [name, value] of Object.entries(entries)) {
    zippable[name] = [typeof value === "string" ? strToU8(value) : value, { level: levelFor(name) }];
  }
  return zipSync(zippable);
}
