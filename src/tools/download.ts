/** download_file: copies a file from a printer's SD card to this computer. */
import { randomBytes } from "node:crypto";
import { mkdir, open, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import * as z from "zod/v4";
import { UserError } from "../errors.js";
import { checkRemotePath } from "../printer/ftps.js";
import {
  localPath,
  onPrinter,
  printerArg,
  result,
  safe,
  type ToolEnv,
  transferProgress,
  WRITE,
} from "./util.js";

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;

/** A name from the SD card as a file name every operating system takes, never hidden and never a path. */
export function localName(remotePath: string): string {
  const name = (remotePath.split("/").pop() ?? "")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: those are what has to go
    .replace(/[\u0000-\u001f\u007f<>:"\\|?*]/g, "_")
    .replace(/^\.+|[. ]+$/g, "")
    .trim();
  if (!name) return "file";
  return RESERVED.test(name) ? `_${name}` : name;
}

const kindOf = async (file: string) => {
  const info = await stat(file).catch(() => undefined);
  return info && (info.isDirectory() ? "folder" : "file");
};

/** Where the file goes: `output`, a file name in it when it is a folder, or the Downloads folder. */
async function target(output: string | undefined, remote: string, downloads: string): Promise<string> {
  const name = localName(remote);
  if (output === undefined) return path.join(downloads, name);
  if (!path.isAbsolute(output)) throw new UserError(`Give \`output\` as an absolute path, not "${output}".`);
  if (/[\\/]$/.test(output) || (await kindOf(output)) === "folder") return path.join(output, name);
  // The content comes from the printer: under another extension it could pass for something else.
  const extension = path.extname(name).toLowerCase();
  if (path.extname(output).toLowerCase() !== extension)
    throw new UserError(
      `\`output\` has to end like the file on the SD card${extension ? ` ("${extension}")` : " (no extension)"}. Name a folder to keep the file's name.`,
    );
  return output;
}

export function registerDownloadTool(env: ToolEnv, known: string[]) {
  env.server.registerTool(
    "download_file",
    {
      title: "Copy a file from the printer",
      description:
        "Bambu Lab: copies one file from a printer's SD card to this computer, e.g. a timelapse video or a sliced file, by default into the Downloads folder. list_files shows what is there. An existing local file is replaced only with `overwrite: true`. The file on the SD card stays as it is.",
      inputSchema: z.object({
        printer: printerArg(known),
        file: z
          .string()
          .min(1)
          .max(1024)
          .describe('Path on the SD card as list_files shows it, e.g. "/timelapse/video_2026-12-20.mp4".'),
        output: localPath("local file or folder to write to")
          .optional()
          .describe("Absolute path of the local file or an existing folder. Default: the Downloads folder."),
        overwrite: z.boolean().optional().describe("Replace an existing local file. Default false."),
      }),
      annotations: WRITE,
    },
    safe(async ({ printer, file, output, overwrite }, ctx) => {
      const { signal } = ctx.mcpReq;
      const remote = checkRemotePath(file);
      const local = await target(output, remote, env.config.downloadsDir);
      const existing = await kindOf(local);
      if (existing === "folder") throw new UserError(`${local} is a folder.`);
      if (existing && !overwrite)
        throw new UserError(
          `${local} exists already. Give another \`output\`, or overwrite: true to replace it.`,
        );
      const { value: info } = await onPrinter(env, printer, (p) =>
        env.printers.fileInfo(p, remote, { signal }),
      );
      if (!info) throw new UserError(`${printer} has no file ${remote}. list_files shows what is there.`);

      // Written next to the target first, so a broken transfer never leaves half a file under its name.
      const part = path.join(
        path.dirname(local),
        `.${path.basename(local)}.${randomBytes(4).toString("hex")}.part`,
      );
      try {
        await mkdir(path.dirname(local), { recursive: true });
        await (await open(part, "wx")).close();
      } catch (e) {
        throw new UserError(`Cannot write to ${path.dirname(local)}: ${(e as Error).message}`);
      }
      try {
        const onBytes = transferProgress(
          ctx,
          `Copying ${path.posix.basename(remote)} from ${printer}`,
          info.size,
        );
        await onPrinter(env, printer, (p) => env.printers.download(p, remote, part, { signal, onBytes }));
        const { size } = await stat(part);
        if (size !== info.size)
          throw new UserError(
            `Only ${size} of ${info.size} bytes arrived, so nothing was saved. If the printer is still writing the file, try again later.`,
          );
        await rename(part, local);
      } finally {
        await rm(part, { force: true });
      }
      const kb = Math.round(info.size / 1024);
      return result(`Copied ${remote} from ${printer} to ${local} (${kb} KB).`, {
        printer,
        file: remote,
        output: local,
        size_kb: kb,
      });
    }),
  );
}
