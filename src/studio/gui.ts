/**
 * Opens a file in Bambu Studio's window on the user's screen. macOS hands the file to the running
 * app (`open -a`), so a second file becomes a new project there; elsewhere a Bambu Studio process
 * is started with the file. Tests replace the operating-system side (GuiSystem).
 */
import { execFile, spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { UserError } from "../errors.js";
import type { StudioLocation } from "./locate.js";

export interface GuiSystem {
  platform: NodeJS.Platform;
  /** Runs a command to completion (argument array, no shell). */
  run(command: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }>;
  /** Starts a detached process and returns its pid, or undefined when it could not start. */
  spawnDetached(command: string, args: string[]): Promise<number | undefined>;
}

export const realGuiSystem: GuiSystem = {
  platform: process.platform,
  run: (command, args) =>
    new Promise((resolve) => {
      execFile(command, args, { timeout: 15_000, windowsHide: true }, (err, stdout, stderr) => {
        const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      });
    }),
  spawnDetached: (command, args) =>
    new Promise((resolve) => {
      try {
        const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: false });
        child.on("error", () => resolve(undefined));
        child.on("spawn", () => {
          child.unref();
          resolve(child.pid);
        });
      } catch {
        resolve(undefined);
      }
    }),
};

export const OPENABLE = [".3mf", ".stl", ".step", ".stp", ".obj", ".amf"];

export async function openInBambuStudio(
  file: string,
  location: StudioLocation,
  sys: GuiSystem = realGuiSystem,
): Promise<{ how: "open -a" | "started" }> {
  if (!path.isAbsolute(file)) throw new UserError("Give the file as an absolute path.");
  const info = await stat(file).catch(() => undefined);
  if (!info?.isFile()) throw new UserError(`There is no file at ${file}.`);
  const ext = path.extname(file).toLowerCase();
  if (!OPENABLE.includes(ext))
    throw new UserError(
      `Bambu Studio does not open ${ext || "files without extension"}. Supported: ${OPENABLE.join(", ")}.`,
    );

  if (sys.platform === "darwin" && location.appBundle) {
    const r = await sys.run("open", ["-a", location.appBundle, file]);
    if (r.code !== 0)
      throw new UserError(
        `macOS could not open the file in Bambu Studio: ${r.stderr.trim() || `exit code ${r.code}`}`,
      );
    return { how: "open -a" };
  }
  const pid = await sys.spawnDetached(location.bin, [file]);
  if (pid === undefined) throw new UserError(`Bambu Studio could not be started (${location.bin}).`);
  return { how: "started" };
}
