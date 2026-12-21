/**
 * Everything the tools do with a printer, behind one interface: the real one talks MQTT, TLS,
 * RTSP and FTPS; tests pass a fake (test/helpers.ts).
 */
import type { Config } from "../config.js";
import { cameraProtocol, type PrinterEntry } from "../printers.js";
import { fetchFramePort6000, fetchFrameRtsp } from "./camera.js";
import {
  deleteFile,
  downloadFile,
  fileInfo,
  type Listing,
  listFiles,
  type RemoteFile,
  uploadFile,
} from "./ftps.js";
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
} from "./mqtt.js";
import type { RawReport } from "./status.js";

export interface CallOptions {
  signal?: AbortSignal;
  /** Overrides the configured MQTT limit, e.g. a short probe before slicing. */
  timeoutMs?: number;
}

export interface PrinterClient {
  report(p: PrinterEntry, o?: CallOptions): Promise<{ report: RawReport; partial: boolean }>;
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
  download(p: PrinterEntry, remotePath: string, localPath: string, o?: CallOptions): Promise<void>;
  upload(p: PrinterEntry, localPath: string, remotePath: string, o?: CallOptions): Promise<void>;
  deleteFile(p: PrinterEntry, remotePath: string, o?: CallOptions): Promise<void>;
}

const CAMERA_TIMEOUT_MS = 15_000;
const FTP_TIMEOUT_MS = 15_000;
/** Silence on the connection, not the whole transfer. */
const TRANSFER_TIMEOUT_MS = 120_000;

export function realPrinterClient(config: Config): PrinterClient {
  const mqtt = (o?: CallOptions) => ({ timeoutMs: o?.timeoutMs ?? config.mqttTimeoutMs, signal: o?.signal });
  return {
    report: (p, o) => fetchReport(p, mqtt(o)),
    setLight: (p, on, o) => setLight(p, on, mqtt(o)),
    control: (p, action, o) => controlPrint(p, action, mqtt(o)),
    speed: (p, level, o) => setSpeedLevel(p, level, mqtt(o)),
    fan: (p, fan, percent, o) => setFan(p, fan, percent, mqtt(o)),
    startPrint: (p, opts, o) => startPrint(p, opts, mqtt(o)),
    snapshot: async (p, o) => {
      const protocol = cameraProtocol(p);
      const opts = { timeoutMs: o?.timeoutMs ?? CAMERA_TIMEOUT_MS, signal: o?.signal };
      if (protocol === "none")
        throw new Error('the camera is switched off for this printer ("camera": "none")');
      if (protocol === "rtsp") return fetchFrameRtsp(p, config.ffmpegPath ?? "ffmpeg", opts);
      return fetchFramePort6000(p, opts);
    },
    listFiles: (p, folder, o) => listFiles(p, folder, o?.timeoutMs ?? FTP_TIMEOUT_MS),
    fileInfo: (p, remote, o) => fileInfo(p, remote, o?.timeoutMs ?? FTP_TIMEOUT_MS),
    download: (p, remote, local, o) => downloadFile(p, remote, local, o?.timeoutMs ?? TRANSFER_TIMEOUT_MS),
    upload: async (p, local, remote, o) => {
      await uploadFile(p, local, remote, o?.timeoutMs ?? TRANSFER_TIMEOUT_MS);
    },
    deleteFile: (p, remote, o) => deleteFile(p, remote, o?.timeoutMs ?? FTP_TIMEOUT_MS),
  };
}
