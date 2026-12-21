/** Resources: the printer list (without access codes), each printer's live status, and its presets. */
import { ProtocolError, ProtocolErrorCode, ResourceTemplate } from "@modelcontextprotocol/server";
import { UserError } from "./errors.js";
import { summarizeReport } from "./printer/status.js";
import { getPrinter, loadPrinters, publicPrinter, studioModel } from "./printers.js";
import { listPresets } from "./studio/presets.js";
import { onPrinter, type ToolEnv } from "./tools/util.js";

const json = (uri: URL, value: unknown) => ({
  contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(value, null, 2) }],
});

const asProtocolError = (e: unknown) =>
  e instanceof UserError ? new ProtocolError(ProtocolErrorCode.InvalidParams, e.message) : e;

const one = (v: string | string[] | undefined) => String(Array.isArray(v) ? v[0] : v);

export function registerResources(env: ToolEnv) {
  const { server, config } = env;
  const listAll = (prefix: string) => async () => {
    try {
      return {
        resources: Object.values(loadPrinters(config)).map((p) => ({
          uri: `${prefix}${p.name}`,
          name: p.name,
          title: [p.name, p.model].filter(Boolean).join(" · "),
          mimeType: "application/json",
        })),
      };
    } catch {
      return { resources: [] };
    }
  };

  server.registerResource(
    "printers",
    "bambu://printers",
    {
      title: "Printer list",
      description:
        "The configured printers: name, model, note, address, nozzle, plate, camera type. No access codes.",
      mimeType: "application/json",
    },
    async (uri) => {
      try {
        return json(uri, Object.values(loadPrinters(config)).map(publicPrinter));
      } catch (e) {
        throw asProtocolError(e);
      }
    },
  );

  server.registerResource(
    "printer-status",
    new ResourceTemplate("bambu://printer/{name}", { list: listAll("bambu://printer/") }),
    {
      title: "Printer status",
      description: "Live status of one printer (the summary printer_status returns).",
      mimeType: "application/json",
    },
    async (uri, vars) => {
      try {
        const name = one(vars.name);
        const { printer, value } = await onPrinter(env, name, (p) => env.printers.report(p));
        const explain = await env.errorText(printer, value.report);
        return json(uri, {
          ...publicPrinter(printer),
          status: summarizeReport(value.report, value.partial, new Date(), explain),
        });
      } catch (e) {
        throw asProtocolError(e);
      }
    },
  );

  server.registerResource(
    "printer-presets",
    new ResourceTemplate("bambu://presets/{name}", { list: listAll("bambu://presets/") }),
    {
      title: "Slicing presets",
      description:
        "Bambu Studio's process and filament presets that fit a printer, for the nozzle in the printer list.",
      mimeType: "application/json",
    },
    async (uri, vars) => {
      try {
        const printer = getPrinter(config, one(vars.name));
        if (!printer.model) throw new UserError(`${printer.name} has no "model" in ${config.printersFile}.`);
        if (!printer.nozzle_mm)
          throw new UserError(
            `${printer.name} has no "nozzle_mm" in ${config.printersFile}; use list_presets.`,
          );
        return json(uri, listPresets(await env.presets(), studioModel(printer.model), printer.nozzle_mm));
      } catch (e) {
        throw asProtocolError(e);
      }
    },
  );
}
