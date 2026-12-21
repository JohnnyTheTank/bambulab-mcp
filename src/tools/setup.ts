/** check_setup and `bambulab-mcp-v2 --check`: what is installed and configured. */
import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import * as z from "zod/v4";
import type { Config } from "../config.js";
import { explainPrinterError, UserError } from "../errors.js";
import type { PrinterClient } from "../printer/client.js";
import { cameraProtocol, loadPrinters, type PrinterList, publicPrinter, studioModel } from "../printers.js";
import { installHint, locateBambuStudio, presetsExist, type StudioLocation } from "../studio/locate.js";
import { PresetLibrary } from "../studio/presets.js";
import { READ, result, safe, type ToolEnv } from "./util.js";

export interface SetupReport {
  /** True when nothing is missing. */
  ok: boolean;
  text: string;
  data: Record<string, unknown>;
}

export interface SetupDeps {
  /** For probe_printers; the real client by default. */
  printers?: PrinterClient;
  locate?: () => Promise<StudioLocation | undefined>;
  /** ffmpeg's version line, or undefined when it does not run. */
  ffmpegVersion?: (bin: string) => Promise<string | undefined>;
  platform?: NodeJS.Platform;
  probe?: boolean;
  signal?: AbortSignal;
}

export const realFfmpegVersion = (bin: string) =>
  new Promise<string | undefined>((resolve) => {
    execFile(bin, ["-version"], { timeout: 10_000, windowsHide: true }, (err, stdout) => {
      resolve(err ? undefined : (/ffmpeg version (\S+)/.exec(String(stdout))?.[1] ?? "unknown version"));
    });
  });

function filePermissions(file: string, platform: NodeJS.Platform): string | undefined {
  if (platform === "win32") return undefined;
  try {
    const mode = statSync(file).mode & 0o777;
    if (mode & 0o077) {
      return `${file} can be read by other users (mode ${mode.toString(8)}); it holds access codes. Run: chmod 600 "${file}"`;
    }
  } catch {
    // Missing: reported elsewhere.
  }
  return undefined;
}

export async function runSetupCheck(config: Config, deps: SetupDeps = {}): Promise<SetupReport> {
  const problems: string[] = [];
  const lines: string[] = [];
  const hints: string[] = [];
  const platform = deps.platform ?? process.platform;
  const data: Record<string, unknown> = { server_version: config.version };

  // Printers
  let printers: PrinterList | undefined;
  try {
    printers = loadPrinters(config);
  } catch (e) {
    problems.push((e as Error).message);
  }
  data.printers_file = config.printersFile;
  if (config.legacyPrintersFile) {
    hints.push(
      `The printer list is read from ${config.printersFile}, the folder of this server's former name (bambu-status-mcp). Move it to ~/.config/bambulab-mcp-v2/printers.json when convenient.`,
    );
  }
  if (printers) {
    const perm = filePermissions(config.printersFile, platform);
    if (perm) hints.push(perm);
    const list = Object.values(printers);
    data.printers = list.map(publicPrinter);
    lines.push(`Printers (${config.printersFile}):`);
    for (const p of list) {
      const facts = [p.model ? studioModel(p.model) : "no model", `camera ${cameraProtocol(p)}`];
      if (p.nozzle_mm) facts.push(`${p.nozzle_mm} mm nozzle`);
      if (p.plate) facts.push(p.plate);
      lines.push(`- ${p.name}: ${p.host}, ${facts.join(", ")}`);
      if (!p.model)
        hints.push(
          `${p.name} has no "model": slicing and camera detection need it (e.g. "A1", "P1S", "X1 Carbon").`,
        );
    }
  }

  // Live probe
  if (printers && deps.probe && deps.printers) {
    const client = deps.printers;
    const announced = client.discover({ signal: deps.signal }).catch((e: Error) => {
      if (e?.name === "AbortError") throw e;
      return undefined;
    });
    // A rejection is handled where it is awaited, after the probes.
    announced.catch(() => undefined);
    const probes = await Promise.all(
      Object.values(printers).map(async (p) => {
        try {
          const { report } = await client.report(p, { timeoutMs: 5000, signal: deps.signal });
          return { name: p.name, ok: true, state: String(report.gcode_state ?? "UNKNOWN") };
        } catch (e) {
          if ((e as Error)?.name === "AbortError") throw e;
          return { name: p.name, ok: false, error: explainPrinterError(p.name, p, config.printersFile, e) };
        }
      }),
    );
    data.reachable = probes;
    for (const probe of probes) {
      if (probe.ok) lines.push(`- ${probe.name} answers (state ${probe.state}).`);
      else problems.push(probe.error!);
    }
    for (const p of Object.values(printers)) {
      const moved = client.movedTo(p);
      if (moved)
        hints.push(
          `${p.name} is at ${moved} now, not at ${p.host}. The server found it there; enter the new address as "host" in ${config.printersFile}, or reserve one in the router.`,
        );
    }
    const listed = new Set(Object.values(printers).map((p) => p.serial));
    // No serial numbers: --init shows them to the user in the terminal.
    const others = (await announced)
      ?.filter((a) => !listed.has(a.serial))
      .map(({ host, model, name }) => ({ host, ...(model ? { model } : {}), ...(name ? { name } : {}) }));
    if (others) data.other_printers = others;
    for (const o of others ?? [])
      hints.push(
        `${o.name ? `"${o.name}"` : "A printer"} (${o.model ?? "unknown model"}) at ${o.host} is on this network but not in the printer list. The user adds it with \`npx -y bambulab-mcp-v2 --init\`.`,
      );
  }

  // ffmpeg for RTSP cameras
  const rtsp = printers ? Object.values(printers).filter((p) => cameraProtocol(p) === "rtsp") : [];
  if (rtsp.length) {
    const bin = config.ffmpegPath ?? "ffmpeg";
    const version = await (deps.ffmpegVersion ?? realFfmpegVersion)(bin);
    data.ffmpeg = version ? { path: bin, version } : null;
    if (version)
      lines.push(`ffmpeg ${version} (${bin}) for the RTSP cameras of ${rtsp.map((p) => p.name).join(", ")}.`);
    else
      problems.push(
        `ffmpeg was not found ("${bin}"), but ${rtsp.map((p) => p.name).join(", ")} stream${rtsp.length === 1 ? "s" : ""} the camera over RTSP. Install it (macOS \`brew install ffmpeg\`, Windows \`winget install ffmpeg\`, Linux your package manager) or set BAMBU_FFMPEG_PATH.`,
      );
  }

  // Bambu Studio
  let location: StudioLocation | undefined;
  try {
    location = await (deps.locate ?? (() => locateBambuStudio(config)))();
    if (!location)
      problems.push(
        `${installHint(platform)} Slicing and opening files need it; printer tools work without it.`,
      );
  } catch (e) {
    problems.push((e as Error).message);
  }
  if (location) {
    data.bambu_studio = {
      path: location.bin,
      found_via: location.source,
      ...(location.version ? { version: location.version } : {}),
      system_presets: location.systemPresets,
      user_presets: location.userPresets,
    };
    lines.push(
      `Bambu Studio${location.version ? ` ${location.version}` : ""} at ${location.appBundle ?? location.bin} (${location.source}).`,
    );
    if (!presetsExist(location)) {
      problems.push(`Bambu Studio's presets were not found at ${location.systemPresets}.`);
    } else {
      try {
        const lib = new PresetLibrary(location.systemPresets, location.userPresets);
        const models = lib.models();
        const user = [...lib.presets().values()].filter((e) => e.user).length;
        lines.push(
          `Presets: ${models.length} printer models, ${user} saved user preset${user === 1 ? "" : "s"}.`,
        );
        data.studio_models = models;
        for (const p of printers ? Object.values(printers) : []) {
          if (p.model && !models.includes(studioModel(p.model))) {
            problems.push(
              `${p.name}: Bambu Studio has no presets for the model "${p.model}". Use one of: ${models.join(", ")}.`,
            );
          }
        }
      } catch (e) {
        problems.push(
          e instanceof UserError ? e.message : `Reading the presets failed: ${(e as Error).message}`,
        );
      }
    }
  }

  // What the server may do
  data.allow_control = config.allowControl;
  data.allow_print = config.allowPrint;
  lines.push(
    `Print control: ${config.allowControl ? "on (BAMBU_ALLOW_CONTROL): pause, resume, stop, speed, fans, deleting files" : "off; BAMBU_ALLOW_CONTROL=true allows pause, resume, stop, speed, fans and deleting files"}.`,
  );
  lines.push(
    `Uploading and starting prints: ${config.allowPrint ? "on (BAMBU_ALLOW_PRINT)" : "off; BAMBU_ALLOW_PRINT=true allows upload_file and start_print"}.`,
  );
  data.require_dialog = config.requireDialog;
  if (config.requireDialog)
    lines.push(
      "Stopping, deleting and starting need a confirmation dialog of the client (BAMBU_REQUIRE_DIALOG).",
    );
  if (!deps.probe && printers) hints.push("probe_printers: true also checks that every printer answers.");

  data.ok = problems.length === 0;
  data.problems = problems;
  data.hints = hints;
  const head = problems.length
    ? `Setup has ${problems.length} problem(s):\n${problems.map((p) => `- ${p}`).join("\n")}`
    : "Setup is complete.";
  return {
    ok: problems.length === 0,
    text: [head, ...lines, ...hints.map((h) => `Note: ${h}`)].join("\n"),
    data,
  };
}

export function registerSetupTools(env: ToolEnv) {
  const { server, config } = env;
  server.registerTool(
    "check_setup",
    {
      title: "Check the setup",
      description:
        "Bambu Lab: reports the printer list (names, models, addresses, camera type; never access codes), Bambu Studio and its presets, ffmpeg for RTSP cameras, and whether print control and starting prints are allowed. Says what is missing. `probe_printers` also checks that every printer answers and names printers on the network that are not in the list.",
      inputSchema: z.object({
        probe_printers: z
          .boolean()
          .optional()
          .describe("Also connect to every printer and look for others (about ten seconds)."),
      }),
      annotations: READ,
    },
    safe(async ({ probe_printers }, ctx) => {
      const report = await runSetupCheck(config, {
        printers: env.printers,
        locate: async () =>
          env.studio().catch((e) => {
            if (e instanceof UserError && /was not found/.test(e.message)) return undefined;
            throw e;
          }),
        probe: probe_printers,
        signal: ctx.mcpReq.signal,
        platform: env.guiSystem?.platform,
      });
      return result(report.text, report.data);
    }),
  );
}
