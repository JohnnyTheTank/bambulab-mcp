/**
 * The printer list: a JSON file (Config.printersFile) with one entry per printer, read again on
 * every call, so a changed access code, address or a new printer works without a restart.
 *
 *   { "a1": { "host": "192.168.1.50", "serial": "...", "access_code": "...",
 *             "model": "A1", "note": "0.4 mm nozzle", "nozzle_mm": 0.4, "plate": "Textured PEI Plate" } }
 *
 * The access code is a secret: it never leaves this module except towards the printer itself.
 */
import { readFileSync } from "node:fs";
import * as z from "zod/v4";
import type { Config } from "./config.js";
import { UserError } from "./errors.js";

export const PLATES = [
  "Textured PEI Plate",
  "High Temp Plate",
  "Cool Plate",
  "Engineering Plate",
  "Supertack Plate",
] as const;
export type Plate = (typeof PLATES)[number];

export const CAMERA_MODES = ["auto", "port6000", "rtsp", "none"] as const;
export type CameraMode = (typeof CAMERA_MODES)[number];
export type CameraProtocol = Exclude<CameraMode, "auto">;

export const PRINTER_NAME = /^[a-z0-9_-]+$/;

export const PrinterSchema = z.object({
  host: z.string().min(1),
  serial: z.string().min(1),
  access_code: z.string().min(1),
  model: z.string().optional(),
  note: z.string().optional(),
  nozzle_mm: z.number().positive().optional(),
  plate: z.enum(PLATES).optional(),
  camera: z.enum(CAMERA_MODES).optional(),
});

export const PrinterListSchema = z.record(
  z.string().regex(PRINTER_NAME, "printer names use a-z, 0-9, _ and -"),
  PrinterSchema,
);

export type PrinterConfig = z.infer<typeof PrinterSchema> & {
  /** Set by the server for an address it found itself: the printer must prove who it is (identity.ts). */
  strictTls?: boolean;
  /** Other ports than the printers use, for a fake one in tests. Never read from the printer list. */
  ports?: { mqtt?: number; camera?: number; ftps?: number };
};
export type PrinterEntry = PrinterConfig & { name: string };
export type PrinterList = Record<string, PrinterEntry>;

/**
 * Model names as people write them, mapped to the name Bambu Studio's machine presets use
 * ("Bambu Lab <model> 0.4 nozzle").
 */
const MODEL_ALIASES: Record<string, string> = {
  a1: "A1",
  "a1 mini": "A1 mini",
  a1mini: "A1 mini",
  a1m: "A1 mini",
  a2l: "A2L",
  p1p: "P1P",
  p1s: "P1S",
  p2s: "P2S",
  x1: "X1",
  x1c: "X1 Carbon",
  "x1 carbon": "X1 Carbon",
  x1e: "X1E",
  x2d: "X2D",
  h2d: "H2D",
  "h2d pro": "H2D Pro",
  h2s: "H2S",
  h2c: "H2C",
  h3c: "H3C",
  p3c: "P3C",
};

/** The model as Bambu Studio names it; unknown names are kept as given. */
export function studioModel(model: string): string {
  const key = model
    .trim()
    .replace(/^bambu\s*lab\s+/i, "")
    .toLowerCase()
    .replace(/\s+/g, " ");
  return MODEL_ALIASES[key] ?? model.trim().replace(/^bambu\s*lab\s+/i, "");
}

/**
 * How the camera of a model is read: the A1 and P1 series send JPEG frames over TLS on port 6000;
 * the X1, H2 and P2 series stream RTSP over TLS on port 322 (read with ffmpeg).
 */
export function cameraProtocol(printer: Pick<PrinterConfig, "model" | "camera">): CameraProtocol {
  if (printer.camera && printer.camera !== "auto") return printer.camera;
  const model = studioModel(printer.model ?? "").toUpperCase();
  if (/^(X|H|P2|P3)/.test(model)) return "rtsp";
  return "port6000";
}

function readList(file: string): unknown {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new UserError(
      `No printer list at ${file}. Run \`npx -y bambulab-mcp-v2 --init\` in a terminal, or create it as {"<name>": {"host": "...", "serial": "...", "access_code": "...", "model": "A1"}}.`,
    );
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new UserError(`${file} is not valid JSON: ${(e as Error).message}`);
  }
}

/** Reads and checks the printer list. Throws a UserError that says what to fix. */
export function loadPrinters(config: Pick<Config, "printersFile">): PrinterList {
  const raw = readList(config.printersFile);
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const bad = Object.keys(raw).filter((name) => !PRINTER_NAME.test(name));
    if (bad.length) {
      throw new UserError(
        `${config.printersFile}: printer names use a-z, 0-9, _ and - only; rename ${bad.map((n) => `"${n}"`).join(", ")}.`,
      );
    }
  }
  const parsed = PrinterListSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new UserError(`${config.printersFile}: ${issues}`);
  }
  const names = Object.keys(parsed.data);
  if (names.length === 0) throw new UserError(`${config.printersFile} lists no printers.`);
  return Object.fromEntries(names.map((name) => [name, { name, ...parsed.data[name]! }]));
}

/** Loads the list and picks one printer by name. */
export function getPrinter(config: Pick<Config, "printersFile">, name: string): PrinterEntry {
  const printers = loadPrinters(config);
  const printer = printers[name];
  if (!printer) {
    throw new UserError(`Unknown printer "${name}". Configured: ${Object.keys(printers).join(", ")}.`);
  }
  return printer;
}

/** What the model may see of a printer: everything but the access code and the serial number. */
export function publicPrinter(p: PrinterEntry) {
  return {
    name: p.name,
    ...(p.model ? { model: p.model } : {}),
    ...(p.note ? { note: p.note } : {}),
    host: p.host,
    ...(p.nozzle_mm ? { nozzle_mm: p.nozzle_mm } : {}),
    ...(p.plate ? { plate: p.plate } : {}),
    camera: cameraProtocol(p),
  };
}

/** `"a1" (A1, 0.4 mm nozzle); "x1c" (X1C)` for tool descriptions and instructions. */
export function describePrinters(printers: PrinterList): string {
  return Object.values(printers)
    .map((p) => {
      const details = [p.model, p.note].filter(Boolean).join(", ");
      return details ? `"${p.name}" (${details})` : `"${p.name}"`;
    })
    .join("; ");
}
