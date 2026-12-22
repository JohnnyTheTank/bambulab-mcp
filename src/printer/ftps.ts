/**
 * The printer's SD card over implicit FTPS on port 990 (user "bblp", the access code). Listing and
 * downloading are always allowed; uploading and deleting are registered only with BAMBU_ALLOW_PRINT and
 * BAMBU_ALLOW_CONTROL.
 */
import { type FileInfo, Client as FtpClient } from "basic-ftp";
import { UserError } from "../errors.js";
import type { PrinterConfig } from "../printers.js";
import { printerTls } from "./identity.js";
import { abortError } from "./mqtt.js";

export const MAX_FILES_PER_FOLDER = 100;
/** Without a folder: the top level plus these folders, where prints and recordings are kept. */
export const DEFAULT_FOLDERS = ["cache", "model", "timelapse"];

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const pad = (n: number) => String(n).padStart(2, "0");

export type ListedEntry =
  { folder: string } | { name: string; size_kb: number; modified?: string } | { note: string };
export type Listing = Record<string, ListedEntry[]>;

/** A path on the SD card: starts with /, no "..", no NUL. */
export function checkRemotePath(path: string, what = "path"): string {
  if (!path.startsWith("/")) throw new UserError(`Start the ${what} with /, e.g. "/model/part.gcode.3mf".`);
  if (path.includes("\0") || path.split("/").includes("..")) throw new UserError(`No ".." in the ${what}.`);
  return path.replace(/\/{2,}/g, "/");
}

/**
 * The printer lists dates as "Dec 05 22:28" (within the last year) or "Dec 05 2023", which
 * basic-ftp leaves unparsed. Returns a sortable time and the text to show.
 */
export function listDate(
  entry: Pick<FileInfo, "rawModifiedAt" | "modifiedAt">,
  now = new Date(),
): { time: number; text?: string } {
  const match = /^([A-Za-z]{3})\s+(\d{1,2})\s+(?:(\d{4})|(\d{1,2}):(\d{2}))$/.exec(
    String(entry.rawModifiedAt ?? "").trim(),
  );
  const month = match ? MONTHS.indexOf(match[1]!.toLowerCase()) : -1;
  if (!match || month < 0)
    return { time: entry.modifiedAt?.getTime() ?? 0, text: entry.rawModifiedAt || undefined };
  const day = Number(match[2]);
  if (match[3]) {
    const year = Number(match[3]);
    return { time: new Date(year, month, day).getTime(), text: `${year}-${pad(month + 1)}-${pad(day)}` };
  }
  const [hour, minute] = [Number(match[4]), Number(match[5])];
  let year = now.getFullYear();
  // No year means the last twelve months, so a date that would lie in the future is last year's.
  if (new Date(year, month, day, hour, minute).getTime() > now.getTime() + 86_400_000) year -= 1;
  return {
    time: new Date(year, month, day, hour, minute).getTime(),
    text: `${year}-${pad(month + 1)}-${pad(day)} ${pad(hour)}:${pad(minute)}`,
  };
}

/** Folders by name, then files newest first, at most MAX_FILES_PER_FOLDER. */
export function describeEntries(
  entries: Pick<FileInfo, "name" | "size" | "isDirectory" | "rawModifiedAt" | "modifiedAt">[],
  now = new Date(),
): ListedEntry[] {
  const folders = entries.filter((e) => e.isDirectory).sort((a, b) => a.name.localeCompare(b.name));
  const files = entries
    .filter((e) => !e.isDirectory)
    .map((entry) => ({ entry, when: listDate(entry, now) }))
    .sort((a, b) => b.when.time - a.when.time || a.entry.name.localeCompare(b.entry.name));
  const listed: ListedEntry[] = [
    ...folders.map((entry) => ({ folder: entry.name })),
    ...files.map(({ entry, when }) => ({
      name: entry.name,
      size_kb: Math.round(entry.size / 1024),
      ...(when.text ? { modified: when.text } : {}),
    })),
  ].slice(0, MAX_FILES_PER_FOLDER);
  const hidden = entries.length - listed.length;
  if (hidden > 0) listed.push({ note: `${hidden} more entries not shown` });
  return listed;
}

export interface FtpOptions {
  /** Silence on the connection, not the whole call. */
  timeoutMs: number;
  signal?: AbortSignal;
}
export interface TransferOptions extends FtpOptions {
  /** Called with the bytes sent or received so far. */
  onBytes?: (bytes: number) => void;
}

/** Connects, runs `use` and disconnects. The signal closes the connection, also in the middle of a transfer. */
async function withCard<T>(
  printer: PrinterConfig,
  { timeoutMs, signal }: FtpOptions,
  use: (client: FtpClient) => Promise<T>,
): Promise<T> {
  if (signal?.aborted) throw abortError();
  const client = new FtpClient(timeoutMs);
  const onAbort = () => client.close();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await client.access({
      host: printer.host,
      port: printer.ports?.ftps ?? 990,
      user: "bblp",
      password: printer.access_code,
      secure: "implicit",
      // The host is needed so the data connection resumes the TLS session of the control connection.
      secureOptions: { ...printerTls(printer), host: printer.host },
    });
    const value = await use(client);
    if (signal?.aborted) throw abortError();
    return value;
  } catch (e) {
    throw signal?.aborted ? abortError() : e;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    client.close();
  }
}

/** Lists one folder, or the top level and DEFAULT_FOLDERS. Nothing is read, written or deleted. */
export function listFiles(printer: PrinterConfig, folder: string | undefined, opts: FtpOptions) {
  return withCard(printer, opts, async (client): Promise<Listing> => {
    if (folder) return { [folder]: describeEntries(await client.list(folder)) };
    const root = await client.list("/");
    const result: Listing = { "/": describeEntries(root) };
    for (const name of DEFAULT_FOLDERS) {
      if (root.some((entry) => entry.isDirectory && entry.name === name)) {
        result[`/${name}`] = describeEntries(await client.list(`/${name}`));
      }
    }
    return result;
  });
}

export interface RemoteFile {
  /** Bytes. */
  size: number;
  /** As the printer writes it, e.g. "Dec 20 18:02". */
  modified: string;
}

/** Size and date of a file on the SD card, or undefined when there is none by that name. */
export function fileInfo(
  printer: PrinterConfig,
  remotePath: string,
  opts: FtpOptions,
): Promise<RemoteFile | undefined> {
  return withCard(printer, opts, async (client) => {
    const at = remotePath.lastIndexOf("/");
    const name = remotePath.slice(at + 1).toLowerCase();
    // The folder is listed instead of asked for the size: the card's file system ignores case.
    const entries = await client.list(remotePath.slice(0, at) || "/").catch((e: { code?: number }) => {
      if (e.code === 550) return [];
      throw e;
    });
    const entry = entries.find((e) => !e.isDirectory && e.name.toLowerCase() === name);
    return entry && { size: entry.size, modified: entry.rawModifiedAt };
  });
}

/** Copies a file from the SD card to a local path. */
export function downloadFile(
  printer: PrinterConfig,
  remotePath: string,
  localPath: string,
  opts: TransferOptions,
) {
  return withCard(printer, opts, async (client) => {
    if (opts.onBytes) client.trackProgress((info) => opts.onBytes!(info.bytes));
    await client.downloadTo(localPath, remotePath);
  });
}

/** Uploads a local file to the SD card. When it is cancelled or breaks off, a part of the file stays there. */
export function uploadFile(
  printer: PrinterConfig,
  localPath: string,
  remotePath: string,
  opts: TransferOptions,
) {
  return withCard(printer, opts, async (client) => {
    const dir = remotePath.slice(0, remotePath.lastIndexOf("/")) || "/";
    if (dir !== "/") await client.ensureDir(dir);
    if (opts.onBytes) client.trackProgress((info) => opts.onBytes!(info.bytes));
    await client.uploadFrom(localPath, remotePath);
  });
}

/** Deletes one file on the SD card (never a folder). */
export function deleteFile(printer: PrinterConfig, remotePath: string, opts: FtpOptions) {
  return withCard(printer, opts, async (client) => {
    await client.remove(remotePath);
  });
}
