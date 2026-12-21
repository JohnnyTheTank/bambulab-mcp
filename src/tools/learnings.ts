/** Learnings: record_learning, list_learnings, forget_learning. list_presets shows the ones for a printer. */
import * as z from "zod/v4";
import {
  activeLearnings,
  forgetLearning,
  LEARNING_CATEGORIES,
  MAX_FILAMENT,
  MAX_LEARNINGS,
  MAX_REASON,
  MAX_TEXT,
  readLearnings,
  recordLearning,
  shown,
} from "../learnings.js";
import { getPrinter } from "../printers.js";
import { printerArg, READ, result, safe, type ToolEnv, WRITE, WRITE_IDEMPOTENT } from "./util.js";

/** list_learnings shows at most this many, the newest: forgotten ones pile up over time. */
const MAX_LISTED = 2 * MAX_LEARNINGS;

const learningId = z.number().int().positive().describe("Id of the learning, as list_learnings shows it.");

export function registerLearningTools(env: ToolEnv, known: string[]) {
  const { server, config } = env;

  server.registerTool(
    "record_learning",
    {
      title: "Record a learning",
      description: `Bambu Studio: saves a short lesson for later slicing and printing on this computer (learnings.json next to the printer list): a setting that failed or worked, how a filament or a printer behaves, or a preference of the user. list_presets shows the learnings that hold for a printer. \`replaces\` swaps an existing learning for a refined one. At most ${MAX_LEARNINGS} learnings; an identical text is refused.`,
      inputSchema: z.object({
        category: z
          .enum(LEARNING_CATEGORIES)
          .describe(
            '"slicing": process settings; "filament": how a material behaves; "printer": something about one printer; "preference": what the user wants.',
          ),
        text: z
          .string()
          .min(1)
          .max(MAX_TEXT)
          .describe(
            'The lesson as one general sentence that holds for later prints, e.g. "Slice tall PETG parts with a 5 mm outer brim."',
          ),
        reason: z
          .string()
          .min(1)
          .max(MAX_REASON)
          .describe('What led to it, e.g. "The hook came off the plate at layer 80; with a brim it held".'),
        printer: printerArg(known).optional().describe("The printer it holds for. Default: all."),
        filament: z
          .string()
          .max(MAX_FILAMENT)
          .optional()
          .describe('The filament or material it holds for, e.g. "PETG".'),
        replaces: learningId.optional().describe("Id of a learning this one refines; that one is forgotten."),
      }),
      annotations: WRITE,
    },
    safe(async ({ category, text, reason, printer, filament, replaces }) => {
      if (printer) getPrinter(config, printer);
      const { learning, replaced, active } = await recordLearning(config, {
        category,
        text,
        reason,
        printer,
        filament,
        replaces,
      });
      return result(
        [
          `Saved learning #${learning.id} (${learning.category}): ${learning.text}`,
          replaced ? `It replaces #${replaced.id}: ${replaced.text}` : undefined,
          `${active} active learning${active === 1 ? "" : "s"}; list_presets shows them.`,
        ]
          .filter(Boolean)
          .join("\n"),
        { learning, ...(replaced ? { replaced_id: replaced.id } : {}), active },
      );
    }),
  );

  server.registerTool(
    "list_learnings",
    {
      title: "List learnings",
      description:
        "Bambu Studio: lists the learnings about slicing and printing with id, category, text, reason, printer, filament and date. Forgotten and replaced ones only with `include_forgotten`.",
      inputSchema: z.object({
        category: z.enum(LEARNING_CATEGORIES).optional().describe("Only this category."),
        include_forgotten: z.boolean().optional().describe("Also list forgotten and replaced learnings."),
      }),
      annotations: READ,
    },
    safe(async ({ category, include_forgotten }) => {
      const all = include_forgotten ? await readLearnings(config) : await activeLearnings(config);
      const matching = all.filter((l) => !category || l.category === category);
      // learnings.json can be changed by hand: the same caps as in list_presets, on every field.
      const learnings = matching.slice(-MAX_LISTED).map((l) => ({
        id: l.id,
        category: l.category,
        text: shown(l.text, MAX_TEXT),
        reason: shown(l.reason, MAX_REASON),
        ...(l.printer ? { printer: shown(l.printer, 80) } : {}),
        ...(l.filament ? { filament: shown(l.filament, 80) } : {}),
        created_at: shown(l.created_at, 30),
        ...(l.forgotten_at ? { forgotten_at: shown(l.forgotten_at, 30) } : {}),
        ...(l.forgotten_reason ? { forgotten_reason: shown(l.forgotten_reason, MAX_REASON) } : {}),
      }));
      const lines = learnings.map(
        (l) =>
          `- #${l.id} [${l.category}] ${l.text} — ${l.reason}${l.printer || l.filament ? ` (${[l.printer, l.filament].filter(Boolean).join(", ")})` : ""}, ${l.created_at.slice(0, 10)}${l.forgotten_at ? ` — forgotten: ${l.forgotten_reason}` : ""}`,
      );
      return result(
        [
          learnings.length
            ? `${learnings.length} learning${learnings.length === 1 ? "" : "s"}${category ? ` in "${category}"` : ""}:`
            : `No ${include_forgotten ? "" : "active "}learnings${category ? ` in "${category}"` : ""}.`,
          ...lines,
          ...(matching.length > learnings.length
            ? [`${matching.length - learnings.length} older ones are not shown.`]
            : []),
        ].join("\n"),
        { learnings, file: config.learningsFile },
      );
    }),
  );

  server.registerTool(
    "forget_learning",
    {
      title: "Forget a learning",
      description:
        "Bambu Studio: marks a learning as forgotten, so list_presets no longer shows it. It stays in the file with the reason; list_learnings with `include_forgotten` shows it. A learning that is already forgotten stays as it is.",
      inputSchema: z.object({
        id: learningId,
        reason: z.string().max(MAX_REASON).optional().describe("Why it no longer holds."),
      }),
      annotations: WRITE_IDEMPOTENT,
    },
    safe(async ({ id, reason }) => {
      const { learning, already } = await forgetLearning(config, id, reason);
      return result(
        already
          ? `Learning #${learning.id} was already forgotten (${learning.forgotten_reason ?? "no reason given"}). Nothing was changed.`
          : `Forgot learning #${learning.id}: ${learning.text}`,
        { learning, already_forgotten: already },
      );
    }),
  );
}
