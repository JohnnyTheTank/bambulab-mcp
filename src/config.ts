/** Runtime configuration from environment variables. */
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface Config {
  version: string;
  /** The printer list in use. */
  printersFile: string;
  /** True when printersFile is the old bambu-status-mcp location, read as a fallback. */
  legacyPrintersFile: boolean;
  /** BAMBU_STUDIO_PATH (or BAMBU_STUDIO_APP) as given; undefined = auto-detect. */
  studioPath?: string;
  /** Folder with Bambu Studio's saved user presets; undefined = the default per operating system. */
  studioUserDir?: string;
  /** ffmpeg for RTSP cameras (X1, H2, P2 series); undefined = "ffmpeg" on PATH. */
  ffmpegPath?: string;
  /** BAMBU_ALLOW_CONTROL: pause, resume, stop, speed, fans and deleting files on the SD card. */
  allowControl: boolean;
  /** BAMBU_ALLOW_PRINT: uploading files to the SD card and starting prints. */
  allowPrint: boolean;
  /** BAMBU_REQUIRE_DIALOG: stop, delete and start only after the client's own confirmation dialog. */
  requireDialog: boolean;
  /** Learnings about slicing and the printers (src/learnings.ts). */
  learningsFile: string;
  /** Where download_file puts files when no other place is named. */
  downloadsDir: string;
  /** Limit for one MQTT exchange (status, light, commands) in ms. */
  mqttTimeoutMs: number;
  /** Limit for one Bambu Studio slicing run in ms. */
  sliceTimeoutMs: number;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

const warn = (message: string) => console.error(`[bambulab-mcp-v2] ${message}`);

export function expandHome(p: string, home = os.homedir()): string {
  if (p === "~") return home;
  if (p.startsWith("~/") || p.startsWith("~\\")) return resolve(home, p.slice(2));
  return p;
}

function positiveInt(name: string, raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback;
  const n = Number(raw);
  if (Number.isInteger(n) && n > 0) return n;
  warn(`${name}=${JSON.stringify(raw)} is not a positive whole number; using ${fallback}.`);
  return fallback;
}

export function flag(raw: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes((raw ?? "").trim().toLowerCase());
}

function packageRoot(): string {
  // Works from src/ (tsx, vitest) and dist/ (bundled).
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 4; i++) {
    if (existsSync(resolve(dir, "package.json"))) return dir;
    dir = resolve(dir, "..");
  }
  return process.cwd();
}

export const DEFAULT_PRINTERS_FILE = (home = os.homedir()) =>
  join(home, ".config", "bambulab-mcp-v2", "printers.json");
export const LEGACY_PRINTERS_FILE = (home = os.homedir()) =>
  join(home, ".config", "bambu-status-mcp", "printers.json");

/**
 * BAMBU_PRINTERS_FILE, else ~/.config/bambulab-mcp-v2/printers.json, else the file of
 * bambu-status-mcp (the former name of this server) when only that one exists.
 */
export function resolvePrintersFile(
  env: NodeJS.ProcessEnv,
  home = os.homedir(),
): { file: string; legacy: boolean } {
  const explicit = env.BAMBU_PRINTERS_FILE?.trim();
  if (explicit) return { file: resolve(expandHome(explicit, home)), legacy: false };
  const current = DEFAULT_PRINTERS_FILE(home);
  const legacy = LEGACY_PRINTERS_FILE(home);
  if (!existsSync(current) && existsSync(legacy)) return { file: legacy, legacy: true };
  return { file: current, legacy: false };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): Config {
  let version = "0.0.0";
  try {
    version = JSON.parse(readFileSync(resolve(packageRoot(), "package.json"), "utf8")).version;
  } catch {
    /* keep the fallback */
  }
  const { file, legacy } = resolvePrintersFile(env, home);
  const studio = env.BAMBU_STUDIO_PATH?.trim() || env.BAMBU_STUDIO_APP?.trim();
  return {
    version,
    printersFile: file,
    legacyPrintersFile: legacy,
    studioPath: studio ? resolve(expandHome(studio, home)) : undefined,
    studioUserDir: env.BAMBU_STUDIO_USER_DIR?.trim()
      ? resolve(expandHome(env.BAMBU_STUDIO_USER_DIR.trim(), home))
      : undefined,
    ffmpegPath: env.BAMBU_FFMPEG_PATH?.trim() ? expandHome(env.BAMBU_FFMPEG_PATH.trim(), home) : undefined,
    allowControl: flag(env.BAMBU_ALLOW_CONTROL),
    allowPrint: flag(env.BAMBU_ALLOW_PRINT),
    requireDialog: flag(env.BAMBU_REQUIRE_DIALOG),
    learningsFile: env.BAMBU_LEARNINGS_FILE?.trim()
      ? resolve(expandHome(env.BAMBU_LEARNINGS_FILE.trim(), home))
      : join(home, ".config", "bambulab-mcp-v2", "learnings.json"),
    downloadsDir: join(home, "Downloads"),
    mqttTimeoutMs: positiveInt("BAMBU_MQTT_TIMEOUT_MS", env.BAMBU_MQTT_TIMEOUT_MS, 10_000),
    sliceTimeoutMs: positiveInt("BAMBU_SLICE_TIMEOUT_MS", env.BAMBU_SLICE_TIMEOUT_MS, 900_000),
  };
}
