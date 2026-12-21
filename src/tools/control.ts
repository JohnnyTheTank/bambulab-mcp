/**
 * Tools that act on a print. None of them is registered by default:
 *
 *   BAMBU_ALLOW_CONTROL=true   control_print (pause, resume, stop), set_speed, set_fan, delete_file
 *   BAMBU_ALLOW_PRINT=true     upload_file, start_print
 *
 * Stopping a print, deleting a file and starting a print also need `confirm: true`, which the
 * instructions tie to the user's explicit go-ahead in the conversation.
 */
import { stat } from "node:fs/promises";
import path from "node:path";
import * as z from "zod/v4";
import { UserError } from "../errors.js";
import { checkRemotePath } from "../printer/ftps.js";
import { FAN_INDEX } from "../printer/mqtt.js";
import { ACTIVE_STATES, type RawReport, SPEED_BY_NAME } from "../printer/status.js";
import {
  DESTRUCTIVE,
  onPrinter,
  printerArg,
  requireConfirm,
  result,
  safe,
  type ToolEnv,
  WRITE,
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
      if (action === "stop") requireConfirm(confirm, `Stopping the print on ${printer}`);
      const report = await stateOf(env, printer, ctx.mcpReq.signal);
      const state = String(report.gcode_state ?? "UNKNOWN");
      if (!ACTIVE_STATES.has(state)) throw new UserError(`${printer} is not printing (state ${state}).`);
      if (action === "pause" && state === "PAUSE") throw new UserError(`${printer} is already paused.`);
      if (action === "resume" && state !== "PAUSE")
        throw new UserError(`${printer} is not paused (state ${state}).`);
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
        "Bambu Lab: deletes one file on a printer's SD card (never a folder). It cannot be undone, so it needs confirm: true after the user agreed. list_files shows the paths.",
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
      requireConfirm(confirm, `Deleting ${file} on ${printer}`);
      await onPrinter(env, printer, (p) => env.printers.deleteFile(p, file, { signal: ctx.mcpReq.signal }));
      return result(`Deleted ${file} on ${printer}.`, { printer, deleted: file });
    }),
  );
}

export function registerPrintTools(env: ToolEnv, known: string[]) {
  const { server } = env;

  server.registerTool(
    "upload_file",
    {
      title: "Upload a sliced file to the printer",
      description:
        "Bambu Lab: copies a sliced .gcode.3mf (e.g. from slice_model) to a printer's SD card. It does not start a print (start_print does).",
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
      }),
      annotations: WRITE_IDEMPOTENT,
    },
    safe(async ({ printer, file, path: remote }, ctx) => {
      if (!path.isAbsolute(file)) throw new UserError("Give the file as an absolute path.");
      if (!/\.gcode\.3mf$/i.test(file))
        throw new UserError("Only sliced .gcode.3mf files can be uploaded. slice_model makes one.");
      const info = await stat(file).catch(() => undefined);
      if (!info?.isFile()) throw new UserError(`There is no file at ${file}.`);
      const target = checkRemotePath(remote ?? `/${path.basename(file)}`);
      if (!/\.gcode\.3mf$/i.test(target))
        throw new UserError('The path on the SD card has to end in ".gcode.3mf".');
      await onPrinter(env, printer, (p) =>
        env.printers.upload(p, file, target, { signal: ctx.mcpReq.signal }),
      );
      return result(
        `Uploaded ${path.basename(file)} (${Math.round(info.size / 1024)} KB) to ${target} on ${printer}. start_print starts it once the user agreed.`,
        { printer, file, path: target, size_kb: Math.round(info.size / 1024) },
      );
    }),
  );

  server.registerTool(
    "start_print",
    {
      title: "Start a print",
      description:
        "Bambu Lab: starts printing a .gcode.3mf that is on the printer's SD card (upload_file puts it there). The printer moves and heats up, so it needs confirm: true after the user agreed, and the plate must be clear. Refused while the printer is busy.",
      inputSchema: z.object({
        printer: printerArg(known),
        path: z.string().max(512).describe('Path on the SD card, e.g. "/part.gcode.3mf".'),
        plate: z.number().int().min(1).max(36).optional().describe("Plate number in the file. Default 1."),
        use_ams: z
          .boolean()
          .optional()
          .describe(
            "Feed from the AMS. Default: true when the printer reports an AMS, else the external spool.",
          ),
        ams_mapping: z
          .array(z.number().int().min(0).max(254))
          .max(16)
          .optional()
          .describe(
            "Slot per filament of the file (AMS slots 0–15 counted across units, 254 the external spool). Default: the active or first loaded slot.",
          ),
        bed_leveling: z.boolean().optional().describe("Default true."),
        flow_calibration: z.boolean().optional().describe("Default false."),
        vibration_calibration: z.boolean().optional().describe("Default false."),
        timelapse: z.boolean().optional().describe("Default false."),
        confirm: confirmArg,
      }),
      annotations: WRITE,
    },
    safe(async (args, ctx) => {
      const file = checkRemotePath(args.path);
      if (!/\.gcode\.3mf$/i.test(file)) throw new UserError("start_print takes a sliced .gcode.3mf.");
      requireConfirm(args.confirm, `Starting ${file} on ${args.printer}`);
      const report = await stateOf(env, args.printer, ctx.mcpReq.signal);
      const state = String(report.gcode_state ?? "UNKNOWN");
      if (ACTIVE_STATES.has(state))
        throw new UserError(
          `${args.printer} is busy (state ${state}). Wait until the current print is done.`,
        );
      const units = report.ams?.ams ?? [];
      const useAms = args.use_ams ?? units.length > 0;
      let mapping = args.ams_mapping;
      if (!mapping) {
        const loaded = units.flatMap((u) =>
          (u.tray ?? []).filter((t) => t.tray_type).map((t) => Number(u.id) * 4 + Number(t.id)),
        );
        const active = Number(report.ams?.tray_now);
        mapping = useAms ? [loaded.includes(active) ? active : (loaded[0] ?? 0)] : [254];
      }
      const { value } = await onPrinter(env, args.printer, (p) =>
        env.printers.startPrint(
          p,
          {
            file,
            plate: args.plate ?? 1,
            useAms,
            amsMapping: mapping,
            timelapse: args.timelapse ?? false,
            bedLeveling: args.bed_leveling ?? true,
            flowCalibration: args.flow_calibration ?? false,
            vibrationCalibration: args.vibration_calibration ?? false,
          },
          { signal: ctx.mcpReq.signal },
        ),
      );
      const source = useAms
        ? `AMS slot${mapping.length > 1 ? "s" : ""} ${mapping.map((m) => m + 1).join(", ")}`
        : "the external spool";
      return result(
        value.confirmed
          ? `${args.printer} starts ${file} (plate ${args.plate ?? 1}, from ${source}). Follow it with printer_status or camera_snapshot.`
          : `Sent ${file} to ${args.printer}, but the printer did not confirm the start. Check with printer_status.`,
        {
          printer: args.printer,
          path: file,
          use_ams: useAms,
          ams_mapping: mapping,
          confirmed: value.confirmed,
        },
      );
    }),
  );
}
