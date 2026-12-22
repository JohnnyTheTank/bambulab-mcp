/** Prompts: starting points a user can pick in the client. */
import * as z from "zod/v4";
import type { ToolEnv } from "./tools/util.js";

const lines = (parts: (string | false | undefined)[]) =>
  parts.filter((l): l is string => typeof l === "string").join("\n");

const user = (text: string) => ({
  messages: [{ role: "user" as const, content: { type: "text" as const, text } }],
});

export function registerPrompts({ server, config }: ToolEnv) {
  server.registerPrompt(
    "check_printers",
    {
      title: "Check my printers",
      description:
        "Status of every printer: what is printing, how far, when it is done, filament and errors.",
    },
    () =>
      user(
        lines([
          "How are my printers doing?",
          "",
          "1. printer_status for all printers.",
          "2. Per printer one line: state, job, progress, finish time. Then anything that needs me: errors (explain HMS codes you know), a filament that runs low, a paused print.",
          "3. If a print looks wrong or an error is unclear, take a camera_snapshot (if it is dark, set_light with picture: true) and say what you see.",
        ]),
      ),
  );

  server.registerPrompt(
    "prepare_print",
    {
      title: "Slice a model for a printer",
      description: "Slice a model for one printer with fitting presets, check the result and hand it over.",
      argsSchema: z.object({
        file: z.string().min(1).describe("Absolute path of the model (STL, 3MF, STEP, OBJ)."),
        printer: z.string().optional().describe("Which printer. Default: the one that is free and fits."),
        filament: z.string().optional().describe('Filament, e.g. "PETG". Default: what is loaded.'),
        process: z.string().optional().describe('Process preset or layer height, e.g. "0.16".'),
      }),
    },
    ({ file, printer, filament, process }) =>
      user(
        lines([
          `Prepare ${file} for printing${printer ? ` on ${printer}` : ""}.`,
          filament && `Filament: ${filament}.`,
          process && `Process: ${process}.`,
          "",
          "1. printer_status: which printer is free, which nozzle and filament it has.",
          "2. list_presets for that printer if the filament or process I named is not an exact preset name.",
          "3. slice_model. Fix what it reports (plate, filament, settings) and slice again if needed.",
          "4. inspect_3mf with include_preview to check plate, time, filament and warnings.",
          config.allowPrint
            ? "5. Tell me the result. Only if I say so: upload_file, then start_print with confirm: true."
            : "5. open_in_bambu_studio so I can check it and send it to the printer, then tell me print time, filament and anything to watch.",
        ]),
      ),
  );

  server.registerPrompt(
    "watch_print",
    {
      title: "Look at a running print",
      description: "Status and a camera picture of one printer, with an assessment of the print.",
      argsSchema: z.object({ printer: z.string().min(1).describe("Which printer.") }),
    },
    ({ printer }) =>
      user(
        lines([
          `Look at the print on ${printer}.`,
          "",
          "1. printer_status for it.",
          "2. Take a camera_snapshot; if the chamber light is off, set_light with on: true and picture: true instead.",
          "3. Judge the picture: spaghetti, detached part, layer shift, stringing, nothing on the plate. Say what you see and how sure you are.",
          config.allowControl
            ? "4. If something is wrong, suggest pausing or stopping; do it only after I agree."
            : "4. If something is wrong, tell me what to do at the printer.",
        ]),
      ),
  );
}
