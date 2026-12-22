/** Command-line flags of `bambulab-mcp-v2`. Without a flag the entry point serves MCP over stdio. */
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { type Config, DEFAULT_PRINTERS_FILE } from "./config.js";
import { explainPrinterError } from "./errors.js";
import { type PrinterClient, realPrinterClient } from "./printer/client.js";
import type { Announcement } from "./printer/discover.js";
import { slicingFacts } from "./printer/status.js";
import { PLATES, PRINTER_NAME, type PrinterConfig, PrinterSchema, studioModel } from "./printers.js";
import { runSetupCheck, type SetupDeps } from "./tools/setup.js";

export const HELP = (version: string) => `bambulab-mcp-v2 ${version}

Usage:
  bambulab-mcp-v2              Run the MCP server over stdio (this is what an MCP client starts)
  bambulab-mcp-v2 --init       Add a printer to the printer list, step by step, with a connection test; finds the
                               printers on this network
                               (also: --add-printer)
  bambulab-mcp-v2 --check      Print the setup report (same as the tool check_setup) and test every
                               printer; exit code 1 when something is missing
  bambulab-mcp-v2 --version    Print the version

Environment:
  BAMBU_PRINTERS_FILE       Printer list (default: ~/.config/bambulab-mcp-v2/printers.json)
  BAMBU_STUDIO_PATH         Bambu Studio executable or BambuStudio.app (default: auto-detect)
  BAMBU_FFMPEG_PATH         ffmpeg for the RTSP cameras of X1, H2 and P2 printers (default: ffmpeg)
  BAMBU_ALLOW_CONTROL       true: pause, resume, stop, speed, fans, deleting files on the SD card
  BAMBU_ALLOW_PRINT         true: uploading files and starting prints
  BAMBU_REQUIRE_DIALOG      true: stop, delete and start only after a dialog of the client

See https://github.com/JohnnyTheTank/bambulab-mcp-v2`;

export interface CliDeps {
  config: Config;
  out?: (text: string) => void;
  /** Asks one question in the terminal; replaced in tests. */
  ask?: (question: string) => Promise<string>;
  /** For --check and the connection test of --init; replaced in tests. */
  printers?: PrinterClient;
  setup?: SetupDeps;
}

/**
 * Handles a command-line flag and returns the exit code, or undefined when no flag was given and
 * the caller should start the server.
 */
export async function runCli(args: string[], deps: CliDeps): Promise<number | undefined> {
  const { config, out = console.log } = deps;
  if (args.includes("--version") || args.includes("-v")) {
    out(config.version);
    return 0;
  }
  if (args.includes("--help") || args.includes("-h")) {
    out(HELP(config.version));
    return 0;
  }
  if (args.includes("--check")) {
    const report = await runSetupCheck(config, {
      printers: deps.printers ?? realPrinterClient(config),
      probe: true,
      ...deps.setup,
    });
    out(report.text);
    return report.ok ? 0 : 1;
  }
  if (args.includes("--init") || args.includes("--add-printer")) return initPrinter(deps);
  return undefined;
}

function terminalAsk(): { ask: (q: string) => Promise<string>; close: () => void } {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return { ask: (q) => rl.question(q), close: () => rl.close() };
}

async function readExisting(file: string): Promise<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`${file} exists but is not valid JSON; fix or move it first.`);
  }
}

/** Lists the printers heard on the network that are not in the list yet and lets the user pick one. */
async function chooseFound(
  client: PrinterClient,
  existing: Record<string, unknown>,
  ask: (q: string) => Promise<string>,
  out: (text: string) => void,
): Promise<Announcement | undefined> {
  out("Looking for printers on this network …");
  const listed = new Set(Object.values(existing).map((p) => (p as { serial?: string } | null)?.serial));
  const found = (await client.discover().catch(() => [])).filter((a) => !listed.has(a.serial));
  if (!found.length) {
    out("  No new printer found (switched off, or on another network). Enter its details by hand.");
    return undefined;
  }
  found.forEach((a, i) => {
    out(
      `  ${i + 1}) ${[a.model ?? "unknown model", a.name && `"${a.name}"`, a.host, `serial ${a.serial}`].filter(Boolean).join(", ")}`,
    );
  });
  for (;;) {
    const answer = (await ask("Which one? Number, or Enter to type the details: ")).trim();
    if (!answer) return undefined;
    const chosen = /^\d+$/.test(answer) ? found[Number(answer) - 1] : undefined;
    if (chosen) return chosen;
    out(`  enter a number from 1 to ${found.length}`);
  }
}

/** `--init`: asks for one printer, tests the connection and adds it to the printer list. */
export async function initPrinter(deps: CliDeps): Promise<number> {
  const { config, out = console.log } = deps;
  // A list read from the former location is written to the new one, with the old entries.
  const file = config.legacyPrintersFile ? DEFAULT_PRINTERS_FILE() : config.printersFile;
  const client = deps.printers ?? realPrinterClient(config);
  const terminal = deps.ask ? undefined : terminalAsk();
  const ask = deps.ask ?? terminal!.ask;
  try {
    const existing = await readExisting(config.legacyPrintersFile ? config.printersFile : file);
    out(`Adds a printer to ${file}.`);
    out(
      "The access code and serial number are on the printer: Settings → WLAN / LAN Only Mode (A1: Settings → Network).",
    );
    out("LAN Only Mode is not required, but the printer and this computer must be on the same network.\n");

    const required = async (q: string, check?: (v: string) => string | undefined): Promise<string> => {
      for (;;) {
        const v = (await ask(q)).trim();
        const problem = v ? check?.(v) : "required";
        if (!problem) return v;
        out(`  ${problem}`);
      }
    };
    const name = await required("Short name (a-z, 0-9, _ -), e.g. a1: ", (v) =>
      PRINTER_NAME.test(v) ? undefined : "use a-z, 0-9, _ and -",
    );
    if (existing[name] && !/^y/i.test(await ask(`"${name}" exists. Replace it? [y/N] `))) {
      out("Nothing changed.");
      return 1;
    }
    const found = await chooseFound(client, existing, ask, out);
    const model =
      found?.model ?? studioModel(await required("Model (A1, A1 mini, P1S, X1 Carbon, H2D, …): "));
    const host = found?.host ?? (await required("IP address: "));
    const serial = found?.serial ?? (await required("Serial number: "));
    const access = await required("Access code: ");
    const note = (await ask("Note for the assistant (optional, e.g. 0.4 mm nozzle, AMS lite): ")).trim();
    const plateAnswer = (await ask(`Build plate (optional; ${PLATES.join(", ")}): `)).trim();
    const plate = PLATES.find((p) => p.toLowerCase() === plateAnswer.toLowerCase());
    if (plateAnswer && !plate) out(`  Unknown plate "${plateAnswer}", left out.`);

    const entry: PrinterConfig = { host, serial, access_code: access, model };
    if (note) entry.note = note;
    if (plate) entry.plate = plate;

    out("\nConnecting …");
    try {
      // A found address comes from the network: the printer there has to prove itself first.
      const { report } = await client.report(
        { name, ...entry, ...(found ? { strictTls: true } : {}) },
        { timeoutMs: 10_000 },
      );
      const facts = slicingFacts(report);
      if (facts.nozzle) entry.nozzle_mm = facts.nozzle;
      out(
        `  ${name} answers: state ${String(report.gcode_state ?? "UNKNOWN")}${facts.nozzle ? `, ${facts.nozzle} mm nozzle` : ""}.`,
      );
    } catch (e) {
      out(`  ${explainPrinterError(name, entry, file, e)}`);
      if (!/^y/i.test(await ask("Save it anyway? [y/N] "))) {
        out("Nothing changed.");
        return 1;
      }
      const nozzle = Number((await ask("Nozzle diameter in mm (optional, e.g. 0.4): ")).trim());
      if (nozzle > 0) entry.nozzle_mm = nozzle;
    }
    PrinterSchema.parse(entry);
    const list = { ...existing, [name]: entry };
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify(list, null, 2)}\n`, { mode: 0o600 });
    // writeFile's mode applies to new files only.
    if (process.platform !== "win32") await chmod(file, 0o600);
    out(
      `\nSaved ${name} to ${file}. Restart your MCP client so the new name shows in the tool descriptions.`,
    );
    return 0;
  } finally {
    terminal?.close();
  }
}
