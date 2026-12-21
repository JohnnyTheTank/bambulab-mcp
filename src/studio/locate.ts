/**
 * Finds Bambu Studio: BAMBU_STUDIO_PATH (or BAMBU_STUDIO_APP) first, then PATH, then the usual
 * places per operating system. Returns the executable, the folder with its bundled presets
 * (`profiles/BBL`) and the folder with the user's saved presets.
 *
 *   macOS    /Applications/BambuStudio.app/Contents/MacOS/BambuStudio, presets in Contents/Resources
 *   Windows  %ProgramFiles%\Bambu Studio\bambu-studio.exe, presets in resources\
 *   Linux    bambu-studio on PATH, /opt, or the Flatpak com.bambulab.BambuStudio
 */
import { constants, existsSync, readFileSync, statSync } from "node:fs";
import { access, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Config } from "../config.js";

export interface StudioLocation {
  /** Executable to start. */
  bin: string;
  /** macOS only: the .app bundle (for `open -a`). */
  appBundle?: string;
  /** Folder with Bambu Studio's own presets: <resources>/profiles/BBL. */
  systemPresets: string;
  /** Folder with one sub-folder per account, each with saved `process` and `filament` presets. */
  userPresets: string;
  version?: string;
  source: "BAMBU_STUDIO_PATH" | "PATH" | "default location";
}

export interface LocateContext {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

const EXECUTABLES = ["bambu-studio.exe", "BambuStudio.exe", "bambu-studio", "BambuStudio", "bambustudio"];
const FLATPAK_ID = "com.bambulab.BambuStudio";

async function isExecutable(file: string, platform: NodeJS.Platform): Promise<boolean> {
  if (platform === "win32" && !/\.(com|exe)$/i.test(file)) return false;
  try {
    if (!statSync(file).isFile()) return false;
    await access(file, platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const isDir = (p: string) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** The folder that holds `profiles/BBL`, looked for next to the executable. */
export function findSystemPresets(bin: string): string {
  const dir = path.dirname(bin);
  const candidates = [
    path.join(dir, "..", "Resources"),
    path.join(dir, "resources"),
    path.join(dir, "..", "resources"),
    path.join(dir, "..", "share", "BambuStudio"),
    path.join(dir, "..", "share", "bambu-studio"),
  ];
  if (bin.includes(FLATPAK_ID)) {
    for (const root of ["/var/lib/flatpak", path.join(os.homedir(), ".local/share/flatpak")]) {
      candidates.push(
        path.join(root, "app", FLATPAK_ID, "current", "active", "files", "share", "BambuStudio"),
      );
    }
  }
  candidates.push("/usr/share/BambuStudio", "/usr/local/share/BambuStudio");
  const found = candidates.find((c) => isDir(path.join(c, "profiles", "BBL")));
  return path.resolve(path.join(found ?? candidates[0]!, "profiles", "BBL"));
}

export function defaultUserPresets({
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
}: LocateContext = {}) {
  if (platform === "darwin") return path.join(home, "Library", "Application Support", "BambuStudio", "user");
  if (platform === "win32")
    return path.join(env.APPDATA ?? path.join(home, "AppData", "Roaming"), "BambuStudio", "user");
  return path.join(env.XDG_CONFIG_HOME ?? path.join(home, ".config"), "BambuStudio", "user");
}

function macVersion(appBundle: string): string | undefined {
  try {
    const plist = readFileSync(path.join(appBundle, "Contents", "Info.plist"), "utf8");
    return /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1];
  } catch {
    return undefined;
  }
}

function describe(
  bin: string,
  source: StudioLocation["source"],
  config: Pick<Config, "studioUserDir">,
  ctx: LocateContext,
): StudioLocation {
  const app = /^(.*\.app)[/\\]Contents[/\\]MacOS[/\\][^/\\]+$/.exec(bin)?.[1];
  return {
    bin,
    ...(app ? { appBundle: app } : {}),
    systemPresets: findSystemPresets(bin),
    userPresets: config.studioUserDir ?? defaultUserPresets(ctx),
    ...(app && macVersion(app) ? { version: macVersion(app) } : {}),
    source,
  };
}

async function inFolder(dir: string, platform: NodeJS.Platform): Promise<string | undefined> {
  for (const name of EXECUTABLES) {
    const candidate = path.join(dir, name);
    if (await isExecutable(candidate, platform)) return candidate;
  }
  return undefined;
}

async function macApps(home: string): Promise<string[]> {
  const out: string[] = [];
  for (const appsDir of ["/Applications", path.join(home, "Applications")]) {
    const names = await readdir(appsDir).catch(() => [] as string[]);
    const apps = names.filter((n) => /^Bambu ?Studio.*\.app$/i.test(n)).sort((a, b) => a.length - b.length);
    for (const app of apps) out.push(path.join(appsDir, app, "Contents", "MacOS", "BambuStudio"));
  }
  return out;
}

function windowsCandidates(env: NodeJS.ProcessEnv): string[] {
  const roots = [
    env.ProgramFiles,
    env["ProgramFiles(x86)"],
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs"),
  ];
  return roots
    .filter((r): r is string => Boolean(r))
    .flatMap((root) => [
      path.join(root, "Bambu Studio", "bambu-studio.exe"),
      path.join(root, "BambuStudio", "bambu-studio.exe"),
    ]);
}

/**
 * Returns Bambu Studio, or undefined when it is not installed. A BAMBU_STUDIO_PATH that points to
 * nothing usable is an error of its own (thrown), not a reason to guess.
 */
export async function locateBambuStudio(
  config: Pick<Config, "studioPath" | "studioUserDir">,
  ctx: LocateContext = {},
): Promise<StudioLocation | undefined> {
  const platform = ctx.platform ?? process.platform;
  const env = ctx.env ?? process.env;
  const home = ctx.home ?? os.homedir();
  const explicit = config.studioPath;
  if (explicit) {
    const inApp = path.join(explicit, "Contents", "MacOS", "BambuStudio");
    if (/\.app[/\\]?$/i.test(explicit) && (await isExecutable(inApp, platform)))
      return describe(inApp, "BAMBU_STUDIO_PATH", config, ctx);
    if (isDir(explicit)) {
      const found = await inFolder(explicit, platform);
      if (found) return describe(found, "BAMBU_STUDIO_PATH", config, ctx);
    } else if (await isExecutable(explicit, platform)) {
      return describe(explicit, "BAMBU_STUDIO_PATH", config, ctx);
    }
    throw new Error(
      `BAMBU_STUDIO_PATH points to "${explicit}", which is neither Bambu Studio's executable, its folder nor BambuStudio.app.`,
    );
  }
  const dirs = (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const found = await inFolder(dir, platform);
    if (found) return describe(found, "PATH", config, ctx);
  }
  const candidates =
    platform === "darwin"
      ? await macApps(home)
      : platform === "win32"
        ? windowsCandidates(env)
        : [
            "/opt/bambu-studio/bin/bambu-studio",
            "/opt/BambuStudio/bin/bambu-studio",
            "/usr/bin/bambu-studio",
            "/usr/local/bin/bambu-studio",
            `/var/lib/flatpak/exports/bin/${FLATPAK_ID}`,
            path.join(home, ".local/share/flatpak/exports/bin", FLATPAK_ID),
          ];
  for (const candidate of candidates) {
    if (await isExecutable(candidate, platform)) return describe(candidate, "default location", config, ctx);
  }
  return undefined;
}

export function installHint(platform: NodeJS.Platform = process.platform): string {
  const where =
    platform === "darwin"
      ? "macOS: `brew install --cask bambu-studio` or the download on https://bambulab.com/download/studio"
      : platform === "win32"
        ? "Windows: `winget install --id Bambulab.Bambustudio` or the installer on https://bambulab.com/download/studio"
        : "Linux: the AppImage or Flatpak (flathub com.bambulab.BambuStudio) from https://bambulab.com/download/studio";
  return `Bambu Studio was not found. Install it (${where}), or set BAMBU_STUDIO_PATH to its executable${platform === "darwin" ? " or BambuStudio.app" : ""}.`;
}

export const presetsExist = (loc: StudioLocation) => existsSync(loc.systemPresets);
