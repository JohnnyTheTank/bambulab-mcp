/** Bambu Studio tools: slicing, the presets that fit a printer, reading a 3MF, opening a file in the window. */
import { Buffer } from "node:buffer";
import * as z from "zod/v4";
import { UserError } from "../errors.js";
import { type SlicingFacts, slicingFacts } from "../printer/status.js";
import { getPrinter, PLATES, studioModel } from "../printers.js";
import { OPENABLE, openInBambuStudio } from "../studio/gui.js";
import { describeInspection, inspect3mf } from "../studio/inspect.js";
import { listPresets } from "../studio/presets.js";
import { MODEL_EXTENSIONS, slice } from "../studio/slicer.js";
import {
  type Image,
  localPath,
  printerArg,
  READ,
  result,
  safe,
  type ToolEnv,
  WRITE,
  WRITE_IDEMPOTENT,
} from "./util.js";

/** Short wait for the printer before slicing: its nozzle and loaded spool are nice to have, not needed. */
const PROBE_TIMEOUT_MS = 5000;

export function registerStudioTools(env: ToolEnv, known: string[]) {
  const { server, config } = env;

  /** The printer's model and nozzle for slicing: the live report wins over the printer list. */
  async function machineFor(name: string, signal?: AbortSignal, nozzleOverride?: number) {
    const printer = getPrinter(config, name);
    if (!printer.model) {
      throw new UserError(
        `Add "model" for ${name} in ${config.printersFile}, as Bambu Studio names it, e.g. "A1", "A1 mini", "P1S" or "X1 Carbon".`,
      );
    }
    const notes: string[] = [];
    let facts: SlicingFacts = {};
    if (nozzleOverride === undefined) {
      try {
        facts = slicingFacts(
          (await env.printers.report(printer, { timeoutMs: PROBE_TIMEOUT_MS, signal })).report,
        );
      } catch (e) {
        if ((e as Error)?.name === "AbortError") throw e;
        notes.push(
          `${name} did not answer, so the nozzle comes from the printer list and its loaded filament is unknown.`,
        );
      }
    }
    if (facts.nozzle && printer.nozzle_mm && facts.nozzle !== printer.nozzle_mm) {
      notes.push(
        `The printer reports a ${facts.nozzle} mm nozzle, the printer list says ${printer.nozzle_mm} mm. Using ${facts.nozzle} mm.`,
      );
    }
    const nozzle = nozzleOverride ?? facts.nozzle ?? printer.nozzle_mm;
    if (!nozzle) {
      throw new UserError(
        `${name} did not answer and has no "nozzle_mm" in ${config.printersFile}, so its nozzle is unknown.`,
      );
    }
    return { printer, model: studioModel(printer.model), nozzle, facts, notes };
  }

  server.registerTool(
    "slice_model",
    {
      title: "Slice a model",
      description:
        "Bambu Studio: slices a model (STL, 3MF, STEP or OBJ) for one printer with Bambu Studio's command line and writes a .gcode.3mf (by default next to the model). It slices for the nozzle the printer reports and, unless told otherwise, for its loaded filament, its plate and the standard process of that nozzle; `settings` changes single process or filament settings, each checked against the result. The file keeps its settings when opened in Bambu Studio's window. Returns the presets used, print time and filament. Nothing is sent to the printer. list_presets shows what `process` and `filament` accept.",
      inputSchema: z.object({
        printer: printerArg(known).describe("Which printer to slice for."),
        file: localPath(`model (${MODEL_EXTENSIONS.join(", ")})`),
        process: z
          .string()
          .max(200)
          .optional()
          .describe(
            'Process preset by name, or a layer height in mm such as "0.16". Default: the standard preset of the nozzle.',
          ),
        filament: z
          .string()
          .max(200)
          .optional()
          .describe(
            'Filament preset, product or material, e.g. "Bambu PETG HF" or "PETG". Default: the filament loaded in the printer.',
          ),
        plate: z
          .enum(PLATES)
          .optional()
          .describe(
            "Build plate. Default: the printer's plate from the printer list, else the model's default.",
          ),
        settings: z
          .record(z.string().max(100), z.union([z.string().max(500), z.number(), z.boolean()]))
          .refine((r) => Object.keys(r).length <= 100, "at most 100 settings")
          .optional()
          .describe(
            'Process or filament settings to change, by Bambu Studio key, e.g. {"sparse_infill_density": "25%", "enable_support": true, "wall_loops": 3, "brim_type": "outer_only", "nozzle_temperature": 215}.',
          ),
        auto_orient: z
          .boolean()
          .optional()
          .describe("Let the slicer turn the model. Default false: it prints as modelled."),
        output: z
          .string()
          .max(4096)
          .optional()
          .describe("Where to write the result; has to end in .gcode.3mf. Default: next to the model."),
      }),
      annotations: WRITE_IDEMPOTENT,
    },
    safe(async (args, ctx) => {
      const signal = ctx.mcpReq.signal;
      const [location, presets, machine] = await Promise.all([
        env.studio(),
        env.presets(),
        machineFor(args.printer, signal),
      ]);
      const summary = await slice(
        {
          printerName: args.printer,
          model: machine.model,
          nozzle: machine.nozzle,
          nozzleType: machine.facts.nozzleType,
          loadedFilamentId: machine.facts.loadedFilamentId,
          file: args.file,
          process: args.process,
          filament: args.filament,
          plate: args.plate ?? machine.printer.plate,
          settings: args.settings,
          autoOrient: args.auto_orient,
          output: args.output,
        },
        { bin: location.bin, presets, timeoutMs: config.sliceTimeoutMs, run: env.runStudio, signal },
      );
      const notes = [...machine.notes, ...(summary.notes ?? [])];
      if (!args.filament && summary.filament_source === "the printer preset's default") {
        notes.push(
          "The printer did not say which spool it would print with, so the preset's default filament was used; name `filament` to choose (printer_status lists the loaded spools).",
        );
      }
      const lines = [
        `Sliced for ${args.printer}: ${summary.output}`,
        `Presets: ${summary.printer} · ${summary.process} · ${summary.filament} (${summary.filament_source}) · ${summary.plate}.`,
      ];
      const facts = [
        summary.print_time && `print time ${summary.print_time}`,
        summary.filament_g && `${summary.filament_g} g`,
        summary.filament_m && `${summary.filament_m} m`,
      ].filter(Boolean);
      if (facts.length) lines.push(`${facts.join(", ")}.`);
      if (summary.changed_settings)
        lines.push(
          `Changed: ${Object.entries(summary.changed_settings)
            .map(([k, v]) => `${k}=${v}`)
            .join(", ")}.`,
        );
      if (summary.warnings?.length) lines.push(`Warnings: ${summary.warnings.join(" ")}`);
      if (notes.length) lines.push(`Notes: ${notes.join(" ")}`);
      lines.push(
        config.allowPrint
          ? "Next: open_in_bambu_studio for the user to check it, or upload_file and start_print once the user agreed."
          : "Next: open_in_bambu_studio, where the user checks it and sends it to the printer.",
      );
      return result(lines.join("\n"), { ...summary, ...(notes.length ? { notes } : {}) });
    }),
  );

  server.registerTool(
    "list_presets",
    {
      title: "List slicing presets",
      description:
        "Bambu Studio: the process presets (layer heights) and filament presets that fit a printer and its nozzle, Bambu Studio's own and the user's saved ones ([user]). Use it to pick `process` and `filament` for slice_model.",
      inputSchema: z.object({
        printer: printerArg(known),
        filter: z
          .string()
          .max(100)
          .optional()
          .describe('Only names containing this text, e.g. "PETG" or "0.16".'),
        nozzle: z
          .number()
          .positive()
          .max(2)
          .optional()
          .describe(
            "Nozzle diameter in mm. Default: what the printer reports, else nozzle_mm from the list.",
          ),
      }),
      annotations: READ,
    },
    safe(async ({ printer, filter, nozzle }, ctx) => {
      const presets = await env.presets();
      const machine = await machineFor(printer, ctx.mcpReq.signal, nozzle);
      const listing = listPresets(presets, machine.model, machine.nozzle, filter);
      const lines = [
        `Presets for ${listing.printer}${filter ? ` matching "${filter}"` : ""}:`,
        `Process (${listing.processes.length}): ${listing.processes.map((p) => `${p.name}${p.user ? " [user]" : ""}${p.name === listing.default_process ? " (default)" : ""}`).join("; ") || "none"}`,
        `Filament (${listing.filaments.length}): ${listing.filaments.map((f) => `${f.family}${f.type ? ` (${f.type})` : ""}${f.user ? " [user]" : ""}`).join("; ") || "none"}`,
      ];
      return result(lines.join("\n"), { ...listing });
    }),
  );

  server.registerTool(
    "inspect_3mf",
    {
      title: "Inspect a 3MF",
      description:
        "Bambu Studio: reads a .gcode.3mf or .3mf without opening it: per plate the print time, filament (type, colour, grams), objects and slicer warnings; the presets, layer height, infill, walls, supports and the settings changed from the presets. `include_preview` adds the plate thumbnail.",
      inputSchema: z.object({
        file: localPath(".3mf or .gcode.3mf"),
        include_preview: z
          .boolean()
          .optional()
          .describe("Add the plate's thumbnail image (PNG). Default false."),
      }),
      annotations: READ,
    },
    safe(async ({ file, include_preview }) => {
      const info = await inspect3mf(file);
      const { thumbnail, ...data } = info;
      const message = describeInspection(info);
      const images: Image[] =
        include_preview && thumbnail
          ? [{ data: Buffer.from(thumbnail.png).toString("base64"), mimeType: "image/png" }]
          : [];
      const tail = include_preview && !thumbnail ? "\nThe file holds no thumbnail." : "";
      return result(
        message + tail,
        { ...data, ...(thumbnail ? { thumbnail: thumbnail.entry } : {}) },
        images,
      );
    }),
  );

  server.registerTool(
    "open_in_bambu_studio",
    {
      title: "Open in Bambu Studio",
      description: `Bambu Studio: opens a file (${OPENABLE.join(", ")}) in Bambu Studio's window on the user's screen, starting it when needed, e.g. a .gcode.3mf from slice_model for the user to check and send to the printer.`,
      inputSchema: z.object({ file: localPath("file") }),
      annotations: WRITE,
    },
    safe(async ({ file }) => {
      const location = await env.studio();
      const r = await openInBambuStudio(file, location, env.guiSystem);
      return result(`Opened ${file} in Bambu Studio.`, { file, how: r.how });
    }),
  );
}
