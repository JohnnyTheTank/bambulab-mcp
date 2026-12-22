/** Bambu Studio tools: slicing, the presets that fit a printer, reading a 3MF, opening a file in the window. */
import { Buffer } from "node:buffer";
import path from "node:path";
import * as z from "zod/v4";
import { UserError } from "../errors.js";
import { learningsFor } from "../learnings.js";
import { planSlots, spoolNotes } from "../printer/match.js";
import {
  type LoadedSpool,
  loadedSpools,
  type RawReport,
  type SlicingFacts,
  slicingFacts,
} from "../printer/status.js";
import { getPrinter, PLATES, studioModel } from "../printers.js";
import { OPENABLE, openInBambuStudio } from "../studio/gui.js";
import { describeInspection, inspect3mf, type PlateInfo } from "../studio/inspect.js";
import { listPresets } from "../studio/presets.js";
import { MAX_COPIES, MAX_FILAMENTS, MODEL_EXTENSIONS, slice } from "../studio/slicer.js";
import {
  type Image,
  localPath,
  printerArg,
  READ,
  result,
  safe,
  type ToolEnv,
  WRITE,
  withHeartbeat,
} from "./util.js";

/** Short wait for the printer before slicing: its nozzle and loaded spool are nice to have, not needed. */
const PROBE_TIMEOUT_MS = 5000;

/** Spools that are too empty for a plate. Slots are planned as start_print does; what does not fit it reports. */
function supplyNotes(plates: PlateInfo[], report: RawReport): string[] {
  const useAms = (report.ams?.ams ?? []).length > 0;
  return plates.flatMap((plate) =>
    spoolNotes(plate.filaments, planSlots(plate.filaments, report, { useAms }).mapping, report).map((note) =>
      plates.length > 1 ? `Plate ${plate.index}: ${note}` : note,
    ),
  );
}

const settingValue = z.union([z.string().max(500), z.number(), z.boolean()]);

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
    let spools: LoadedSpool[] = [];
    let live: RawReport | undefined;
    if (nozzleOverride === undefined) {
      try {
        const { report } = await env.printers.report(printer, { timeoutMs: PROBE_TIMEOUT_MS, signal });
        facts = slicingFacts(report);
        spools = loadedSpools(report);
        live = report;
      } catch (e) {
        if ((e as Error)?.name === "AbortError") throw e;
        notes.push(
          `${name} did not answer, so the nozzle comes from the printer list and its loaded filament is unknown.`,
        );
      }
    }
    if (facts.mixedNozzles)
      notes.push(
        `The hotends hold different nozzles (${facts.mixedNozzles.join(" and ")} mm). Sliced for ${facts.nozzle} mm on both; for a mix use Bambu Studio's window.`,
      );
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
    return { printer, model: studioModel(printer.model), nozzle, facts, spools, live, notes };
  }

  server.registerTool(
    "slice_model",
    {
      title: "Slice a model",
      description: `Bambu Studio: slices a model (STL, 3MF, STEP or OBJ) for one printer with Bambu Studio's command line and writes a .gcode.3mf (by default next to the model). It slices for the nozzle the printer reports and, unless told otherwise, for its loaded filament, its plate and the standard process of that nozzle; \`settings\` changes single process or filament settings, each checked against the result. Several filaments: \`filaments\` lists them; a 3MF keeps its own assignment of objects and colours to filament 1, 2, …, \`more_files\` adds STL, STEP or OBJ models with their own filament to the plate, and \`assemble\` joins them into one multi-colour object. \`copies\`, \`scale\` and \`rotate\` multiply, resize and turn the model. A project saved by Bambu Studio keeps its plates and layout, and \`plate_number\` slices one of them; other models are arranged on the plate. An existing file is not replaced: the default name gets a number. The file keeps its settings when opened in Bambu Studio's window. Returns the presets used, print time and filament. Nothing is sent to the printer. list_presets shows what \`process\` and \`filament\` accept.`,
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
        filaments: z
          .array(z.string().min(1).max(200))
          .min(1)
          .max(MAX_FILAMENTS)
          .optional()
          .describe(
            'Several filaments instead of `filament`: filament 1, 2, … of the print, e.g. ["Bambu PETG HF", "Support for PLA/PETG"]. For supports in another material set support_filament or support_interface_filament to the number in `settings`.',
          ),
        file_filament: z
          .number()
          .int()
          .min(1)
          .max(MAX_FILAMENTS)
          .optional()
          .describe("Which filament prints `file`. Default 1; a 3MF keeps its own assignment."),
        more_files: z
          .array(
            z.object({
              file: localPath("model (.stl, .step, .stp, .obj)"),
              filament: z
                .number()
                .int()
                .min(1)
                .max(MAX_FILAMENTS)
                .optional()
                .describe("Its filament. Default 1."),
            }),
          )
          .max(50)
          .optional()
          .describe("Further models for the same plate, e.g. the lid of a box in another colour."),
        assemble: z
          .boolean()
          .optional()
          .describe(
            "Join `file` and `more_files` into one object, each part where it was modelled, e.g. a sign and its raised letters. Default false: arranged side by side.",
          ),
        plate: z
          .enum(PLATES)
          .optional()
          .describe(
            "Build plate. Default: the printer's plate from the printer list, else the one a project names, else the model's default.",
          ),
        settings: z
          .record(
            z.string().max(100),
            z.union([settingValue, z.array(settingValue).min(1).max(MAX_FILAMENTS)]),
          )
          .refine((r) => Object.keys(r).length <= 100, "at most 100 settings")
          .optional()
          .describe(
            'Process or filament settings to change, by Bambu Studio key, e.g. {"sparse_infill_density": "25%", "enable_support": true, "wall_loops": 3, "brim_type": "outer_only", "nozzle_temperature": 215}. With several filaments a filament setting takes a list with one value per filament, e.g. "nozzle_temperature": [220, 245].',
          ),
        auto_orient: z
          .boolean()
          .optional()
          .describe("Let the slicer turn the model. Default false: it prints as modelled."),
        plate_number: z
          .number()
          .int()
          .min(1)
          .max(36)
          .optional()
          .describe("Slice only this plate of a project saved by Bambu Studio. Default: all plates."),
        copies: z
          .number()
          .int()
          .min(1)
          .max(MAX_COPIES)
          .optional()
          .describe(
            "How often to print the model (with `more_files`: every one of them). Copies that do not fit on one plate go on further plates; those of a project have to fit on its plate. Default 1.",
          ),
        scale: z
          .number()
          .min(0.01)
          .max(100)
          .optional()
          .describe("Size factor in all directions, e.g. 1.5 for 150 % or 25.4 for a model in inches."),
        rotate: z
          .object({
            x: z.number().min(-360).max(360).optional(),
            y: z.number().min(-360).max(360).optional(),
            z: z.number().min(-360).max(360).optional(),
          })
          .optional()
          .describe(
            'Turn every object before slicing, in degrees around the x axis, then y, then z (up), e.g. {"x": 90} to lay a standing part on its back.',
          ),
        arrange: z
          .boolean()
          .optional()
          .describe(
            "Arrange the objects anew. Default: only where the file brings no layout, and when a project was made for another bed size.",
          ),
        output: z
          .string()
          .max(4096)
          .optional()
          .describe("Where to write the result; has to end in .gcode.3mf. Default: next to the model."),
        overwrite: z.boolean().optional().describe("Replace an existing output file. Default false."),
      }),
      annotations: WRITE,
    },
    safe(async (args, ctx) => {
      const signal = ctx.mcpReq.signal;
      if (args.filament && args.filaments) throw new UserError("Pass either `filament` or `filaments`.");
      if (args.assemble && !args.more_files?.length)
        throw new UserError("`assemble` joins `file` with `more_files`; name those.");
      const [location, presets, machine] = await Promise.all([
        env.studio(),
        env.presets(),
        machineFor(args.printer, signal),
      ]);
      const work = slice(
        {
          printerName: args.printer,
          model: machine.model,
          nozzle: machine.nozzle,
          nozzleType: machine.facts.nozzleType,
          loadedFilamentId: machine.facts.loadedFilamentId,
          file: args.file,
          process: args.process,
          filaments: args.filaments ?? (args.filament ? [args.filament] : undefined),
          fileFilament: args.file_filament ?? (args.more_files?.length ? 1 : undefined),
          moreFiles: args.more_files,
          assemble: args.assemble,
          spools: machine.spools,
          plate: args.plate ?? machine.printer.plate,
          settings: args.settings,
          autoOrient: args.auto_orient,
          plateNumber: args.plate_number,
          copies: args.copies,
          scale: args.scale,
          rotate: args.rotate,
          arrange: args.arrange,
          output: args.output,
          overwrite: args.overwrite,
        },
        { bin: location.bin, presets, timeoutMs: config.sliceTimeoutMs, run: env.runStudio, signal },
      );
      const summary = await withHeartbeat(ctx, `Slicing ${path.basename(args.file)}`, work);
      const notes = [...machine.notes, ...(summary.notes ?? [])];
      if (!args.filament && !args.filaments && summary.filament_source === "the printer preset's default") {
        notes.push(
          "The printer did not say which spool it would print with, so the preset's default filament was used; name `filament` to choose (printer_status lists the loaded spools).",
        );
      }
      const lines = [
        `Sliced for ${args.printer}: ${summary.output}`,
        `Presets: ${summary.printer} · ${summary.process} · ${summary.filaments ? summary.filaments.map((f, i) => `${i + 1}: ${f}`).join(", ") : `${summary.filament} (${summary.filament_source})`} · ${summary.plate}.`,
      ];
      const plates = (await inspect3mf(summary.output)).plates.filter((p) => p.print_seconds !== undefined);
      if (plates.length > 1 && (args.copies ?? 1) > 1)
        notes.push(`The copies need ${plates.length} plates, each of them a print of its own.`);
      if (machine.live) notes.push(...supplyNotes(plates, machine.live));
      const several = plates.length > 1 || plates.some((p) => p.filaments.length > 1);
      if (several) {
        for (const p of plates)
          lines.push(
            `Plate ${p.index}: ${[p.print_time, p.weight_g && `${p.weight_g} g`].filter(Boolean).join(", ")}; ${p.filaments
              .map(
                (f) => `filament ${f.id} ${[f.type, f.color].filter(Boolean).join(" ")} ${f.used_g ?? 0} g`,
              )
              .join(", ")} (with the waste of filament changes).`,
          );
      } else {
        const facts = [
          summary.print_time && `print time ${summary.print_time}`,
          summary.filament_g && `${summary.filament_g} g`,
          summary.filament_m && `${summary.filament_m} m`,
        ].filter(Boolean);
        if (facts.length) lines.push(`${facts.join(", ")}.`);
      }
      const unused = (summary.filaments ?? [])
        .map((_, i) => i + 1)
        .filter((id) => !plates.some((p) => p.filaments.some((f) => f.id === id)));
      if (unused.length)
        notes.push(
          `Filament ${unused.join(", ")} is not used by the model. \`file_filament\`, \`more_files\` or settings such as support_interface_filament assign it.`,
        );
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
      return result(lines.join("\n"), {
        ...summary,
        ...(several ? { plates } : {}),
        ...(notes.length ? { notes } : {}),
      });
    }),
  );

  server.registerTool(
    "list_presets",
    {
      title: "List slicing presets",
      description:
        "Bambu Studio: the process presets (layer heights) and filament presets that fit a printer and its nozzle, Bambu Studio's own and the user's saved ones ([user]), and the learnings recorded for the printer. Use it to pick `process` and `filament` for slice_model.",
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
      const learnings = await learningsFor(env.config, printer);
      if (learnings) lines.push(learnings);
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
        plate_number: z
          .number()
          .int()
          .min(1)
          .max(36)
          .optional()
          .describe("Which plate's thumbnail to show. Default: the first one the file holds."),
      }),
      annotations: READ,
    },
    safe(async ({ file, include_preview, plate_number }) => {
      const info = await inspect3mf(file, include_preview ? plate_number : undefined);
      const { thumbnail, ...data } = info;
      const message = describeInspection(info);
      const images: Image[] =
        include_preview && thumbnail
          ? [{ data: Buffer.from(thumbnail.png).toString("base64"), mimeType: "image/png" }]
          : [];
      const tail =
        include_preview && !thumbnail
          ? `\nThe file holds no thumbnail${plate_number ? ` of plate ${plate_number}` : ""}.`
          : "";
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
