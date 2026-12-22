/**
 * Tools that act on a print. None of them is registered by default:
 *
 *   BAMBU_ALLOW_CONTROL=true   control_print (pause, resume, stop), set_speed, set_fan, delete_file
 *   BAMBU_ALLOW_PRINT=true     upload_file, start_print
 *
 * Stopping a print, deleting a file and starting a print also need the user's approval (`approval`
 * in util.ts): `confirm: true`, which the instructions tie to the user's explicit go-ahead in the
 * conversation, or the client's dialog. start_print and upload_file read the sliced file and refuse
 * one that does not fit the printer (src/printer/match.ts).
 */
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as z from "zod/v4";
import { UserError } from "../errors.js";
import type { TransferCallOptions } from "../printer/client.js";
import type { RemoteFile } from "../printer/ftps.js";
import { checkRemotePath } from "../printer/ftps.js";
import { MULTI_NOZZLE_MODELS, machineProblems, planSlots, spoolNotes } from "../printer/match.js";
import { FAN_INDEX } from "../printer/mqtt.js";
import { ACTIVE_STATES, hotends, type RawReport, SPEED_BY_NAME, slicingFacts } from "../printer/status.js";
import { getPrinter, type PrinterEntry, studioModel } from "../printers.js";
import { type Inspection, inspect3mf } from "../studio/inspect.js";
import {
  approval,
  DESTRUCTIVE,
  onPrinter,
  printerArg,
  result,
  safe,
  type ToolEnv,
  transferProgress,
  WRITE_IDEMPOTENT,
} from "./util.js";

const confirmArg = z
  .boolean()
  .optional()
  .describe("true only after the user agreed to exactly this in the conversation.");

const unconfirmed = (printer: string, what: string) =>
  `Sent "${what}" to ${printer}, but the printer did not confirm it. Check with printer_status.`;

async function stateOf(env: ToolEnv, printer: string, signal?: AbortSignal): Promise<RawReport> {
  const { value } = await onPrinter(env, printer, (p) => env.printers.report(p, { signal }));
  return value.report;
}

/** A complete report: a partial one can lack the state, the nozzle or the spools, and checks need them all. */
async function fullStateOf(env: ToolEnv, printer: string, signal?: AbortSignal): Promise<RawReport> {
  const { value } = await onPrinter(env, printer, (p) => env.printers.report(p, { signal }));
  if (value.partial || typeof value.report.gcode_state !== "string")
    throw new UserError(
      `${printer} sent only part of its status, so nothing could be checked and nothing was done. Try again in a moment.`,
    );
  return value.report;
}

/** Throws when the file does not fit the printer or that cannot be told. */
function requireFit(file: string, sliced: Inspection, printer: PrinterEntry, report: RawReport) {
  const { problems, unknown } = machineProblems(sliced, printer, slicingFacts(report).nozzle);
  if (problems.length)
    throw new UserError(
      `${file} does not fit ${printer.name}: ${problems.join("; ")}. Slice the model again for ${printer.name} (slice_model).`,
    );
  if (unknown.length)
    throw new UserError(`Whether ${file} fits ${printer.name} cannot be checked: ${unknown.join("; ")}.`);
}

/** "x.gcode.3mf" on the card is the file of the running print. */
const isPrinting = (report: RawReport, file: string) =>
  ACTIVE_STATES.has(String(report.gcode_state)) &&
  [report.gcode_file, report.subtask_name].some((name) => {
    const base = (v: string) =>
      path.posix
        .basename(v)
        .replace(/(\.gcode)?\.3mf$|\.gcode$/i, "")
        .toLowerCase();
    return typeof name === "string" && name !== "" && base(name) === base(file);
  });

const cardKey = (printer: string, file: string, info: RemoteFile) =>
  JSON.stringify([printer, file, info.size, info.modified]);

/** Copies a file from the SD card into a temporary folder and reads it. */
async function inspectRemote(
  env: ToolEnv,
  printer: string,
  file: string,
  opts: TransferCallOptions,
): Promise<Inspection> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bambulab-mcp-v2-check-"));
  try {
    const local = path.join(dir, "file.gcode.3mf");
    await onPrinter(env, printer, (p) => env.printers.download(p, file, local, opts));
    return await inspect3mf(local).catch((e) => {
      // The message names the temporary copy; the user knows the file by its path on the card.
      throw e instanceof UserError ? new UserError(e.message.replaceAll(local, file)) : e;
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function registerControlTools(env: ToolEnv, known: string[]) {
  const { server } = env;

  server.registerTool(
    "control_print",
    {
      title: "Pause, resume or stop a print",
      description:
        "Bambu Lab: pauses, resumes or stops the running print. Stopping cannot be undone: the print is lost, so `stop` needs confirm: true after the user agreed.",
      inputSchema: z.object({
        printer: printerArg(known),
        action: z.enum(["pause", "resume", "stop"]),
        confirm: confirmArg,
      }),
      annotations: DESTRUCTIVE,
    },
    safe(async ({ printer, action, confirm }, ctx) => {
      const report = await stateOf(env, printer, ctx.mcpReq.signal);
      const state = String(report.gcode_state ?? "UNKNOWN");
      if (!ACTIVE_STATES.has(state)) throw new UserError(`${printer} is not printing (state ${state}).`);
      if (action === "pause" && state === "PAUSE") throw new UserError(`${printer} is already paused.`);
      if (action === "resume" && state !== "PAUSE")
        throw new UserError(`${printer} is not paused (state ${state}).`);
      if (action === "stop") {
        const progress = report.mc_percent !== undefined ? `, ${Number(report.mc_percent)} % done` : "";
        const open = approval(
          env,
          ctx,
          confirm,
          `Stopping the print on ${printer}`,
          [`Job: ${report.subtask_name || "unknown"}${progress}. The print is lost.`],
          String(report.subtask_name ?? ""),
        );
        if (open) return open;
      }
      const { value } = await onPrinter(env, printer, (p) =>
        env.printers.control(p, action, { signal: ctx.mcpReq.signal }),
      );
      const done = { pause: "paused", resume: "resumed", stop: "stopped" }[action];
      const job = report.subtask_name ? ` "${report.subtask_name}"` : "";
      return result(value.confirmed ? `${printer}: print${job} ${done}.` : unconfirmed(printer, action), {
        printer,
        action,
        confirmed: value.confirmed,
      });
    }),
  );

  server.registerTool(
    "set_speed",
    {
      title: "Set the print speed",
      description:
        "Bambu Lab: sets the speed level of the running print: silent (50 %), standard (100 %), sport (124 %) or ludicrous (166 %).",
      inputSchema: z.object({
        printer: printerArg(known),
        level: z.enum(["silent", "standard", "sport", "ludicrous"]),
      }),
      annotations: WRITE_IDEMPOTENT,
    },
    safe(async ({ printer, level }, ctx) => {
      const report = await stateOf(env, printer, ctx.mcpReq.signal);
      if (!ACTIVE_STATES.has(String(report.gcode_state)))
        throw new UserError(`${printer} is not printing; the speed level applies to a running print.`);
      const { value } = await onPrinter(env, printer, (p) =>
        env.printers.speed(p, SPEED_BY_NAME[level], { signal: ctx.mcpReq.signal }),
      );
      return result(
        value.confirmed ? `${printer}: speed set to ${level}.` : unconfirmed(printer, `speed ${level}`),
        {
          printer,
          level,
          confirmed: value.confirmed,
        },
      );
    }),
  );

  server.registerTool(
    "set_fan",
    {
      title: "Set a fan",
      description:
        "Bambu Lab: sets the part cooling fan (part), the auxiliary fan (aux, not on the A1 series) or the chamber fan (chamber, X1/P1S/H2 series) to 0–100 %. The print's G-code may set it again at the next layer.",
      inputSchema: z.object({
        printer: printerArg(known),
        fan: z.enum(Object.keys(FAN_INDEX) as [keyof typeof FAN_INDEX, ...(keyof typeof FAN_INDEX)[]]),
        percent: z.number().min(0).max(100),
      }),
      annotations: WRITE_IDEMPOTENT,
    },
    safe(async ({ printer, fan, percent }, ctx) => {
      const { value } = await onPrinter(env, printer, (p) =>
        env.printers.fan(p, fan, percent, { signal: ctx.mcpReq.signal }),
      );
      return result(
        value.confirmed
          ? `${printer}: ${fan} fan set to ${Math.round(percent)} %.`
          : unconfirmed(printer, `${fan} fan ${percent} %`),
        { printer, fan, percent, confirmed: value.confirmed },
      );
    }),
  );

  server.registerTool(
    "delete_file",
    {
      title: "Delete a file on the printer",
      description:
        "Bambu Lab: deletes one file on a printer's SD card (never a folder, never the file of the running print). It cannot be undone, so it needs confirm: true after the user agreed. list_files shows the paths.",
      inputSchema: z.object({
        printer: printerArg(known),
        path: z.string().max(512).describe('Path on the SD card, e.g. "/cache/part.gcode.3mf".'),
        confirm: confirmArg,
      }),
      annotations: DESTRUCTIVE,
    },
    safe(async ({ printer, path: remote, confirm }, ctx) => {
      const file = checkRemotePath(remote);
      if (file.endsWith("/")) throw new UserError("Name a file, not a folder.");
      const signal = ctx.mcpReq.signal;
      if (isPrinting(await fullStateOf(env, printer, signal), file))
        throw new UserError(`${file} is the file ${printer} is printing. It can be deleted after the print.`);
      const { value: info } = await onPrinter(env, printer, (p) =>
        env.printers.fileInfo(p, file, { signal }),
      );
      if (!info) throw new UserError(`There is no file ${file} on ${printer}. list_files shows its files.`);
      const open = approval(env, ctx, confirm, `Deleting ${file} on ${printer}`, [
        `${Math.round(info.size / 1024)} KB, saved ${info.modified}. It cannot be restored.`,
      ]);
      if (open) return open;
      await onPrinter(env, printer, (p) => env.printers.deleteFile(p, file, { signal }));
      return result(`Deleted ${file} on ${printer}.`, { printer, deleted: file });
    }),
  );
}

export function registerPrintTools(env: ToolEnv, known: string[]) {
  const { server } = env;
  /**
   * What the files on the SD cards hold, by name, size and date. The printers send about 200 KB/s,
   * so a file uploaded or checked before is not read again for the start.
   */
  const inspected = new Map<string, Inspection>();

  server.registerTool(
    "upload_file",
    {
      title: "Upload a sliced file to the printer",
      description:
        "Bambu Lab: copies a sliced .gcode.3mf (e.g. from slice_model) to a printer's SD card. A file sliced for another printer model or nozzle is refused, and an existing file is replaced only with overwrite: true. It does not start a print (start_print does).",
      inputSchema: z.object({
        printer: printerArg(known),
        file: z.string().min(1).max(4096).describe("Absolute path of the local .gcode.3mf."),
        path: z
          .string()
          .max(512)
          .optional()
          .describe(
            'Where to put it on the SD card. Default: the top level with the same name, e.g. "/part.gcode.3mf".',
          ),
        overwrite: z
          .boolean()
          .optional()
          .describe("Replace a file of the same name on the SD card. Default false."),
      }),
      annotations: DESTRUCTIVE,
    },
    safe(async ({ printer, file, path: remote, overwrite }, ctx) => {
      const signal = ctx.mcpReq.signal;
      if (!path.isAbsolute(file)) throw new UserError("Give the file as an absolute path.");
      if (!/\.gcode\.3mf$/i.test(file))
        throw new UserError("Only sliced .gcode.3mf files can be uploaded. slice_model makes one.");
      const info = await stat(file).catch(() => undefined);
      if (!info?.isFile()) throw new UserError(`There is no file at ${file}.`);
      const target = checkRemotePath(remote ?? `/${path.basename(file)}`);
      if (!/\.gcode\.3mf$/i.test(target))
        throw new UserError('The path on the SD card has to end in ".gcode.3mf".');

      const sliced = await inspect3mf(file);
      if (!sliced.sliced) throw new UserError(`${file} is not sliced. slice_model slices it.`);
      const report = await fullStateOf(env, printer, signal);
      requireFit(path.basename(file), sliced, getPrinter(env.config, printer), report);
      const { value: existing } = await onPrinter(env, printer, (p) =>
        env.printers.fileInfo(p, target, { signal }),
      );
      if (existing !== undefined) {
        if (isPrinting(report, target))
          throw new UserError(`${target} is the file ${printer} is printing. Choose another \`path\`.`);
        if (!overwrite)
          throw new UserError(
            `${target} is already on ${printer} (${Math.round(existing.size / 1024)} KB). Choose another \`path\`, or pass overwrite: true to replace it.`,
          );
      }
      const onBytes = transferProgress(ctx, `Uploading ${path.basename(file)} to ${printer}`, info.size);
      await onPrinter(env, printer, (p) => env.printers.upload(p, file, target, { signal, onBytes })).catch(
        (e) => {
          const why =
            (e as Error)?.name === "AbortError" ? "The upload was cancelled." : (e as Error).message;
          throw new UserError(
            `${why} A part of ${target} may be on the SD card of ${printer}. Do not print it; upload it again with overwrite: true.`,
          );
        },
      );
      const { value: written } = await onPrinter(env, printer, (p) =>
        env.printers.fileInfo(p, target, { signal }),
      );
      if (written?.size !== info.size)
        throw new UserError(
          `The upload of ${target} to ${printer} is incomplete (${written?.size ?? 0} of ${info.size} bytes). Do not print it; upload it again with overwrite: true.`,
        );
      inspected.set(cardKey(printer, target, written), { ...sliced, thumbnail: undefined });
      return result(
        `Uploaded ${path.basename(file)} (${Math.round(info.size / 1024)} KB) to ${target} on ${printer}${existing !== undefined ? ", replacing the old file" : ""}. start_print starts it once the user agreed.`,
        {
          printer,
          file,
          path: target,
          size_kb: Math.round(info.size / 1024),
          replaced: existing !== undefined,
        },
      );
    }),
  );

  server.registerTool(
    "start_print",
    {
      title: "Start a print",
      description:
        "Bambu Lab: starts printing a .gcode.3mf that is on the printer's SD card (upload_file puts it there). The file is read first (a large one takes a while) and refused when it was sliced for another printer model or nozzle, or when its materials are not loaded; every filament gets the AMS slot with the same material and the closest colour. The printer moves and heats up, so it needs confirm: true after the user agreed, and the plate must be clear. Without confirm it reports what would be printed and from which slots. Refused while the printer is busy and on printers with several nozzles (H2D, H2C, X2D, H3C, P3C).",
      inputSchema: z.object({
        printer: printerArg(known),
        path: z.string().max(512).describe('Path on the SD card, e.g. "/part.gcode.3mf".'),
        plate: z
          .number()
          .int()
          .min(1)
          .max(36)
          .optional()
          .describe("Plate number in the file. Needed only when the file holds several sliced plates."),
        use_ams: z
          .boolean()
          .optional()
          .describe(
            "Feed from the AMS. Default: true when the printer reports an AMS, else the external spool.",
          ),
        ams_mapping: z
          .array(z.number().int().min(-1).max(254))
          .max(16)
          .optional()
          .describe(
            "Slot per filament of the file: AMS slots 0–15 counted across units, 128 and up an AMS HT, 254 the external spool, -1 for a filament the plate does not use. Default: chosen by material and colour.",
          ),
        accept_filament_mismatch: z
          .boolean()
          .optional()
          .describe(
            "Start although the loaded material differs from the file's. Only when the user was told about the difference and wants it.",
          ),
        bed_leveling: z.boolean().optional().describe("Default true."),
        flow_calibration: z.boolean().optional().describe("Default false."),
        vibration_calibration: z.boolean().optional().describe("Default false."),
        timelapse: z.boolean().optional().describe("Default false."),
        confirm: confirmArg,
      }),
      annotations: DESTRUCTIVE,
    },
    safe(async (args, ctx) => {
      const signal = ctx.mcpReq.signal;
      const name = args.printer;
      const file = checkRemotePath(args.path);
      if (!/\.gcode\.3mf$/i.test(file)) throw new UserError("start_print takes a sliced .gcode.3mf.");
      const entry = getPrinter(env.config, name);
      let report = await fullStateOf(env, name, signal);
      if (MULTI_NOZZLE_MODELS.has(studioModel(entry.model ?? "")) || hotends(report).length > 1)
        throw new UserError(
          `${name} has several nozzles, and this server cannot tell it which nozzle prints which filament. Open the file with open_in_bambu_studio; the user starts it from there.`,
        );
      const refuseWhenBusy = () => {
        if (ACTIVE_STATES.has(String(report.gcode_state)))
          throw new UserError(
            `${name} is busy (state ${report.gcode_state}). Wait until the current print is done.`,
          );
      };
      refuseWhenBusy();

      const { value: info } = await onPrinter(env, name, (p) => env.printers.fileInfo(p, file, { signal }));
      if (!info)
        throw new UserError(
          `There is no ${file} on ${name}. list_files shows its files, upload_file adds one.`,
        );
      const key = cardKey(name, file, info);
      let sliced = inspected.get(key);
      if (!sliced) {
        const onBytes = transferProgress(ctx, `Reading ${file} from ${name}`, info.size);
        sliced = { ...(await inspectRemote(env, name, file, { signal, onBytes })), thumbnail: undefined };
        inspected.set(key, sliced);
        // That can take minutes: somebody may have started a print or changed a spool meanwhile.
        report = await fullStateOf(env, name, signal);
        refuseWhenBusy();
      }
      const plates = sliced.plates.filter((p) => p.print_seconds !== undefined);
      if (!plates.length) throw new UserError(`${file} holds no sliced plate. slice_model slices a model.`);
      const numbers = plates.map((p) => p.index).join(", ");
      if (args.plate === undefined && plates.length > 1)
        throw new UserError(`${file} holds the sliced plates ${numbers}. Name one with \`plate\`.`);
      const plate = args.plate === undefined ? plates[0] : plates.find((p) => p.index === args.plate);
      if (!plate) throw new UserError(`${file} has no sliced plate ${args.plate}; it holds ${numbers}.`);

      requireFit(file, sliced, entry, report);
      if (!plate.filaments.length)
        throw new UserError(
          `${file} does not say which filament plate ${plate.index} uses, so it cannot be checked. Slice the model again (slice_model).`,
        );
      const slots = args.ams_mapping?.filter((slot) => slot >= 0);
      const useAms =
        args.use_ams ??
        (slots?.length ? slots.some((slot) => slot < 254) : (report.ams?.ams ?? []).length > 0);
      if (!useAms && slots?.some((slot) => slot < 254))
        throw new UserError("ams_mapping names AMS slots, but use_ams is false. Leave one of them out.");
      const plan = planSlots(plate.filaments, report, {
        useAms,
        mapping: args.ams_mapping,
        total: sliced.filaments?.length,
      });
      const wrong = [...plan.blocked, ...(args.accept_filament_mismatch ? [] : plan.mismatched)];
      if (wrong.length) {
        throw new UserError(
          `${file} does not match what is loaded in ${name}: ${wrong.join("; ")}. Load the right filament, slice for the loaded one, or choose the slots with ams_mapping.${plan.blocked.length ? "" : " If the user knows about the difference and wants it anyway: accept_filament_mismatch: true."}`,
        );
      }

      const source = plan.uses.join(", ");
      const notes = [
        ...plan.notes,
        ...spoolNotes(plate.filaments, plan.mapping, report),
        ...plan.mismatched.map((p) => `Material differs, accepted: ${p}.`),
        ...(plate.warnings.length ? [`Slicer warnings: ${plate.warnings.join(" ")}`] : []),
      ];
      const open = approval(env, ctx, args.confirm, `Starting ${file} on ${name}`, [
        `Plate ${plate.index}${plate.print_time ? `, ${plate.print_time}` : ""}${plate.weight_g ? `, ${plate.weight_g} g` : ""}; ${source}.`,
        ...notes,
        "The build plate must be clear and in place.",
      ]);
      if (open) return open;

      const { value } = await onPrinter(env, name, (p) =>
        env.printers.startPrint(
          p,
          {
            file,
            plate: plate.index,
            useAms,
            amsMapping: plan.mapping,
            timelapse: args.timelapse ?? false,
            bedLeveling: args.bed_leveling ?? true,
            flowCalibration: args.flow_calibration ?? false,
            vibrationCalibration: args.vibration_calibration ?? false,
          },
          { signal },
        ),
      );
      return result(
        [
          value.confirmed
            ? `${name} starts ${file} (plate ${plate.index}, ${source}). Follow it with printer_status or camera_snapshot.`
            : `Sent ${file} to ${name}, but the printer did not confirm the start. Check with printer_status.`,
          ...notes.map((n) => `Note: ${n}`),
        ].join("\n"),
        {
          printer: name,
          path: file,
          plate: plate.index,
          ...(plate.print_time ? { print_time: plate.print_time } : {}),
          use_ams: useAms,
          ams_mapping: plan.mapping,
          confirmed: value.confirmed,
          ...(notes.length ? { notes } : {}),
        },
      );
    }),
  );
}
