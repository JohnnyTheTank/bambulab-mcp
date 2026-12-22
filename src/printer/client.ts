/**
 * Everything the tools do with a printer, behind one interface: the real one talks MQTT, TLS,
 * RTSP and FTPS; tests pass a fake (test/helpers.ts).
 */
import type { Config } from "../config.js";
import { cameraProtocol, type PrinterEntry } from "../printers.js";
import { fetchFramePort6000, fetchFrameRtsp } from "./camera.js";
import { type Announcement, listenForPrinters } from "./discover.js";
import {
  deleteFile,
  downloadFile,
  fileInfo,
  type Listing,
  listFiles,
  type RemoteFile,
  uploadFile,
} from "./ftps.js";
import { verifyIdentity } from "./identity.js";
import {
  controlPrint,
  type Fan,
  fetchReport,
  type PrintAction,
  type StartPrintOptions,
  setFan,
  setLight,
  setSpeedLevel,
  startPrint,
  watchReports,
} from "./mqtt.js";
import { Relocator } from "./relocate.js";
import type { RawReport } from "./status.js";

export interface CallOptions {
  signal?: AbortSignal;
  /** Overrides the configured MQTT limit, e.g. a short probe before slicing. */
  timeoutMs?: number;
}

export interface TransferCallOptions extends CallOptions {
  /** Called with the bytes sent or received so far. */
  onBytes?: (bytes: number) => void;
}

export interface PrinterClient {
  report(p: PrinterEntry, o?: CallOptions): Promise<{ report: RawReport; partial: boolean }>;
  /**
   * Keeps a connection open and hands the merged report to `onReport` after every change, until it
   * returns true or the time is up. Throws when the printer is gone for a while.
   */
  watch(
    p: PrinterEntry,
    onReport: (report: RawReport) => boolean,
    o: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<void>;
  setLight(p: PrinterEntry, on: boolean, o?: CallOptions): Promise<{ confirmed: boolean }>;
  control(p: PrinterEntry, action: PrintAction, o?: CallOptions): Promise<{ confirmed: boolean }>;
  speed(p: PrinterEntry, level: 1 | 2 | 3 | 4, o?: CallOptions): Promise<{ confirmed: boolean }>;
  fan(p: PrinterEntry, fan: Fan, percent: number, o?: CallOptions): Promise<{ confirmed: boolean }>;
  startPrint(p: PrinterEntry, opts: StartPrintOptions, o?: CallOptions): Promise<{ confirmed: boolean }>;
  /** One JPEG from the camera; the protocol follows the model (cameraProtocol). */
  snapshot(p: PrinterEntry, o?: CallOptions): Promise<Buffer>;
  listFiles(p: PrinterEntry, folder: string | undefined, o?: CallOptions): Promise<Listing>;
  /** Size and date of a file on the SD card, undefined when it is not there. */
  fileInfo(p: PrinterEntry, remotePath: string, o?: CallOptions): Promise<RemoteFile | undefined>;
  download(p: PrinterEntry, remotePath: string, localPath: string, o?: TransferCallOptions): Promise<void>;
  upload(p: PrinterEntry, localPath: string, remotePath: string, o?: TransferCallOptions): Promise<void>;
  deleteFile(p: PrinterEntry, remotePath: string, o?: CallOptions): Promise<void>;
  /** Printers that announce themselves on the network. Unproven: anybody can send such a message. */
  discover(o?: CallOptions): Promise<Announcement[]>;
  /** The printer's address when it was found at another one than the printer list says. */
  movedTo(p: PrinterEntry): string | undefined;
}

const CAMERA_TIMEOUT_MS = 15_000;
const FTP_TIMEOUT_MS = 15_000;
/** Silence on the connection, not the whole transfer. */
const TRANSFER_TIMEOUT_MS = 120_000;

export function realPrinterClient(config: Config): PrinterClient {
  const mqtt = (o?: CallOptions) => ({ timeoutMs: o?.timeoutMs ?? config.mqttTimeoutMs, signal: o?.signal });
  const ftp = (o?: TransferCallOptions, timeoutMs = FTP_TIMEOUT_MS) => ({
    timeoutMs: o?.timeoutMs ?? timeoutMs,
    signal: o?.signal,
    onBytes: o?.onBytes,
  });
  const relocator = new Relocator({
    listen: listenForPrinters,
    verify: (host, serial) => verifyIdentity(host, serial),
  });
  /** Every call goes through here, so a printer with a new address is found by all of them. */
  const at = <T>(p: PrinterEntry, o: CallOptions | undefined, call: (p: PrinterEntry) => Promise<T>) =>
    relocator.run(p, o?.signal, call);
  return {
    report: (p, o) => at(p, o, (q) => fetchReport(q, mqtt(o))),
    watch: (p, onReport, o) => at(p, o, (q) => watchReports(q, onReport, o)),
    setLight: (p, on, o) => at(p, o, (q) => setLight(q, on, mqtt(o))),
    control: (p, action, o) => at(p, o, (q) => controlPrint(q, action, mqtt(o))),
    speed: (p, level, o) => at(p, o, (q) => setSpeedLevel(q, level, mqtt(o))),
    fan: (p, fan, percent, o) => at(p, o, (q) => setFan(q, fan, percent, mqtt(o))),
    startPrint: (p, opts, o) => at(p, o, (q) => startPrint(q, opts, mqtt(o))),
    snapshot: async (p, o) => {
      const protocol = cameraProtocol(p);
      const opts = { timeoutMs: o?.timeoutMs ?? CAMERA_TIMEOUT_MS, signal: o?.signal };
      if (protocol === "none")
        throw new Error('the camera is switched off for this printer ("camera": "none")');
      if (protocol === "rtsp") return at(p, o, (q) => fetchFrameRtsp(q, config.ffmpegPath ?? "ffmpeg", opts));
      return at(p, o, (q) => fetchFramePort6000(q, opts));
    },
    listFiles: (p, folder, o) => at(p, o, (q) => listFiles(q, folder, ftp(o))),
    fileInfo: (p, remote, o) => at(p, o, (q) => fileInfo(q, remote, ftp(o))),
    download: (p, remote, local, o) =>
      at(p, o, (q) => downloadFile(q, remote, local, ftp(o, TRANSFER_TIMEOUT_MS))),
    upload: (p, local, remote, o) =>
      at(p, o, (q) => uploadFile(q, local, remote, ftp(o, TRANSFER_TIMEOUT_MS))),
    deleteFile: (p, remote, o) => at(p, o, (q) => deleteFile(q, remote, ftp(o))),
    discover: (o) => listenForPrinters(o),
    movedTo: (p) => relocator.movedTo(p),
  };
}
