/**
 * MQTT on port 8883 (TLS, user "bblp", the access code as password): the printer's report topic
 * `device/<serial>/report` and its request topic `device/<serial>/request`. Each call connects,
 * does one exchange and disconnects, so nothing stays open between tool calls.
 *
 * TLS verification is off for the address in the printer list (identity.ts). Use this on a network
 * you trust.
 */
import mqtt, { type IClientOptions } from "mqtt";
import type { PrinterConfig } from "../printers.js";
import { printerTls } from "./identity.js";
import type { RawReport } from "./status.js";

export interface ExchangeOptions {
  timeoutMs: number;
  signal?: AbortSignal;
}

/** The connection broke after it was up: a command may have reached the printer, so it is not sent again. */
export class ConnectionLostError extends Error {
  override name = "ConnectionLostError";
}

type Finish<T> = (error: Error | null, value?: T) => void;
type Message = Record<string, Record<string, unknown> | undefined>;

export function abortError(): Error {
  const e = new Error("The request was cancelled.");
  e.name = "AbortError";
  return e;
}

/** Options instead of a URL: mqtt.js parses URLs with the deprecated url.parse(). */
function connection(printer: PrinterConfig): IClientOptions {
  const options = {
    protocol: "mqtts" as const,
    host: printer.host,
    port: printer.ports?.mqtt ?? 8883,
    username: "bblp",
    password: printer.access_code,
    // mqtt.js hands all options to tls.connect; its types do not know checkServerIdentity.
    ...printerTls(printer),
  };
  return options as IClientOptions;
}

/**
 * Connects, subscribes to the report topic, publishes `request` (if any) and hands every message
 * to `onMessage` until one of the handlers calls `finish`, the time is up or the signal aborts.
 */
function exchange<T>(
  printer: PrinterConfig,
  { timeoutMs, signal }: ExchangeOptions,
  handlers: {
    request?: object;
    onMessage: (message: Message, finish: Finish<T>) => void;
    onTimeout: (connected: boolean, finish: Finish<T>) => void;
  },
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    let connected = false;
    let done = false;
    const client = mqtt.connect({
      ...connection(printer),
      reconnectPeriod: 0,
      // A printer on the LAN answers in well under a second.
      connectTimeout: Math.min(4000, timeoutMs),
    });
    const onAbort = () => finish(abortError());
    const finish: Finish<T> = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      client.end(true);
      if (error) reject(error);
      else resolve(value as T);
    };
    const timer = setTimeout(() => handlers.onTimeout(connected, finish), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });

    client.on("connect", () => {
      connected = true;
      client.subscribe(`device/${printer.serial}/report`, (error) => {
        if (error) return finish(error);
        if (handlers.request)
          client.publish(`device/${printer.serial}/request`, JSON.stringify(handlers.request));
      });
    });
    client.on("message", (_topic, payload) => {
      let message: unknown;
      try {
        message = JSON.parse(payload.toString());
      } catch {
        return;
      }
      if (message && typeof message === "object") handlers.onMessage(message as Message, finish);
    });
    client.on("error", (error) =>
      finish(connected ? new ConnectionLostError(`the connection broke: ${error.message}`) : error),
    );
  });
}

const PUSHALL = { pushing: { sequence_id: "0", command: "pushall", version: 1, push_target: 1 } };

/**
 * Asks for one full report. Printers of the A1 and P1 series otherwise send only the fields that
 * changed, so reports are merged until a full one arrives. On a timeout, whatever arrived is
 * returned as partial.
 */
export function fetchReport(
  printer: PrinterConfig,
  opts: ExchangeOptions,
): Promise<{ report: RawReport; partial: boolean }> {
  const report: RawReport = {};
  return exchange(printer, opts, {
    request: PUSHALL,
    onMessage: (message, finish) => {
      const print = message.print;
      if (!print || typeof print !== "object") return;
      Object.assign(report, print);
      const full = typeof print.gcode_state === "string" && Object.keys(print).length > 20;
      if (full) finish(null, { report, partial: false });
    },
    onTimeout: (connected, finish) => {
      if (Object.keys(report).length > 0) finish(null, { report, partial: true });
      else finish(new Error(connected ? "connected, but the printer sent no report" : "not reachable"));
    },
  });
}

/** The printer pushes changes on its own; a full report now and then repairs what was missed. */
const FULL_REPORT_EVERY_MS = 5 * 60_000;
/** Without a connection for this long, the printer counts as gone. */
const GONE_AFTER_MS = 60_000;
const CHECK_EVERY_MS = 5000;

export interface WatchOptions extends ExchangeOptions {
  /** How long the printer may stay away before the wait ends. Default: a minute. */
  goneAfterMs?: number;
}

/**
 * Stays connected and hands the merged report to `onReport` after every message, until it returns
 * true (resolves), the time is up (resolves), the signal aborts or the printer is gone. A dropped
 * connection is opened again.
 */
export function watchReports(
  printer: PrinterConfig,
  onReport: (report: RawReport) => boolean,
  { timeoutMs, signal, goneAfterMs = GONE_AFTER_MS }: WatchOptions,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const report: RawReport = {};
    let everConnected = false;
    // Counted in checks instead of clock time: while the computer sleeps nobody can answer.
    let checksWithout = 0;
    let done = false;
    const client = mqtt.connect({
      ...connection(printer),
      reconnectPeriod: 5000,
      connectTimeout: 4000,
      keepalive: 20,
      resubscribe: false,
    });
    const finish = (error?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(refresh);
      clearInterval(gone);
      signal?.removeEventListener("abort", onAbort);
      client.end(true);
      if (error) reject(error);
      else resolve();
    };
    const onAbort = () => finish(abortError());
    const askForAll = () => {
      if (client.connected) client.publish(`device/${printer.serial}/request`, JSON.stringify(PUSHALL));
    };
    const timer = setTimeout(() => finish(everConnected ? undefined : new Error("not reachable")), timeoutMs);
    const refresh = setInterval(askForAll, FULL_REPORT_EVERY_MS);
    const gone = setInterval(() => {
      checksWithout = client.connected || !everConnected ? 0 : checksWithout + 1;
      if (checksWithout * CHECK_EVERY_MS >= goneAfterMs)
        finish(new ConnectionLostError("the connection broke and the printer has not answered since"));
    }, CHECK_EVERY_MS);
    signal?.addEventListener("abort", onAbort, { once: true });

    client.on("connect", () => {
      everConnected = true;
      client.subscribe(`device/${printer.serial}/report`, (error) => {
        if (!error) askForAll();
      });
    });
    client.on("error", (error) => {
      // Later errors are followed by a new attempt.
      if (!everConnected) finish(error);
    });
    client.on("message", (_topic, payload) => {
      let print: unknown;
      try {
        print = JSON.parse(payload.toString())?.print;
      } catch {
        return;
      }
      if (done || !print || typeof print !== "object") return;
      Object.assign(report, print);
      try {
        if (onReport(report)) finish();
      } catch (error) {
        finish(error as Error);
      }
    });
  });
}

let sequence = Date.now() % 1_000_000_000;
const nextSequence = () => String(++sequence);

/** The printer has said no. `code` is its error code, when it sent one. */
export class CommandRefusedError extends Error {
  override name = "CommandRefusedError";
  constructor(
    command: string,
    reason: string,
    readonly code?: number,
  ) {
    super(`the printer refused "${command}" (${reason})`);
  }
}

/**
 * What the printer's answer to a command says: true (done), an error (refused), or undefined when it
 * says neither. A refusal can come as an `err_code` alone, without `result`: an A1 answers that way
 * to a start_print it does not accept, so a missing `result` never counts as success.
 */
export function readAnswer(answer: Record<string, unknown>): true | CommandRefusedError | undefined {
  const command = String(answer.command);
  const code = Number(answer.err_code) || undefined;
  const result = answer.result === undefined ? undefined : String(answer.result).toLowerCase();
  if (code !== undefined) {
    const hex = code.toString(16).toUpperCase().padStart(8, "0");
    const reason = [answer.reason, `error ${hex.slice(0, 4)}-${hex.slice(4)}`].filter(Boolean).join(", ");
    return new CommandRefusedError(command, reason, code);
  }
  if (result === undefined) return undefined;
  if (result === "success" || result === "ok") return true;
  return new CommandRefusedError(command, String(answer.reason || result));
}

/**
 * Publishes a command (`{ print: {...} }` or `{ system: {...} }`) and waits for the printer's
 * answer with the same command and sequence id. `alsoConfirmedBy` accepts another message as
 * proof, e.g. a report that shows the new state. Without an answer in time the command counts as
 * sent but unconfirmed; a refusal is an error.
 */
export function sendCommand(
  printer: PrinterConfig,
  payload: { print?: Record<string, unknown>; system?: Record<string, unknown> },
  opts: ExchangeOptions,
  alsoConfirmedBy?: (message: Message) => boolean,
): Promise<{ confirmed: boolean }> {
  const key = payload.print ? "print" : "system";
  const body: Record<string, unknown> = { ...payload[key], sequence_id: nextSequence() };
  return exchange(printer, opts, {
    request: { [key]: body },
    onMessage: (message, finish) => {
      const answer = message[key];
      if (answer && answer.command === body.command && String(answer.sequence_id) === body.sequence_id) {
        const verdict = readAnswer(answer);
        if (verdict instanceof Error) return finish(verdict);
        if (verdict) return finish(null, { confirmed: true });
      }
      if (alsoConfirmedBy?.(message)) finish(null, { confirmed: true });
    },
    onTimeout: (connected, finish) => {
      if (connected) finish(null, { confirmed: false });
      else finish(new Error("not reachable"));
    },
  });
}

/** Switches the chamber light. */
export function setLight(printer: PrinterConfig, on: boolean, opts: ExchangeOptions) {
  const mode = on ? "on" : "off";
  return sendCommand(
    printer,
    {
      system: {
        command: "ledctrl",
        led_node: "chamber_light",
        led_mode: mode,
        led_on_time: 500,
        led_off_time: 500,
        loop_times: 0,
        interval_time: 0,
      },
    },
    opts,
    (message) => {
      const lights = message.print?.lights_report as { node: string; mode: string }[] | undefined;
      return lights?.find?.((l) => l.node === "chamber_light")?.mode === mode;
    },
  );
}

export type PrintAction = "pause" | "resume" | "stop";

/** Pause, resume or stop the running print. */
export function controlPrint(printer: PrinterConfig, action: PrintAction, opts: ExchangeOptions) {
  return sendCommand(printer, { print: { command: action, param: "" } }, opts);
}

/** Speed level 1 (silent) to 4 (ludicrous). */
export function setSpeedLevel(printer: PrinterConfig, level: 1 | 2 | 3 | 4, opts: ExchangeOptions) {
  return sendCommand(printer, { print: { command: "print_speed", param: String(level) } }, opts);
}

/** Fan index in M106: P1 part cooling, P2 auxiliary, P3 chamber. */
export const FAN_INDEX = { part: 1, aux: 2, chamber: 3 } as const;
export type Fan = keyof typeof FAN_INDEX;

/** Sets a fan through G-code (M106 P<n> S<0–255>). */
export function setFan(printer: PrinterConfig, fan: Fan, percent: number, opts: ExchangeOptions) {
  const value = Math.round((Math.max(0, Math.min(100, percent)) / 100) * 255);
  return sendCommand(
    printer,
    { print: { command: "gcode_line", param: `M106 P${FAN_INDEX[fan]} S${value}\n` } },
    opts,
  );
}

export interface StartPrintOptions {
  /** Path of the .gcode.3mf on the SD card, starting with /. */
  file: string;
  plate: number;
  useAms: boolean;
  /** Filament slot per filament of the file (AMS: 0–15, external spool: 254). */
  amsMapping?: number[];
  timelapse: boolean;
  bedLeveling: boolean;
  flowCalibration: boolean;
  vibrationCalibration: boolean;
}

/**
 * Starts a sliced project file that is already on the SD card (the `project_file` command, as
 * Bambu Studio and Handy send it in LAN mode).
 */
export function startPrint(printer: PrinterConfig, o: StartPrintOptions, opts: ExchangeOptions) {
  const name = o.file.split("/").pop() ?? o.file;
  return sendCommand(
    printer,
    {
      print: {
        command: "project_file",
        param: `Metadata/plate_${o.plate}.gcode`,
        project_id: "0",
        profile_id: "0",
        task_id: "0",
        subtask_id: "0",
        subtask_name: name.replace(/\.gcode\.3mf$/i, ""),
        file: name,
        url: `file:///sdcard${o.file}`,
        md5: "",
        timelapse: o.timelapse,
        bed_type: "auto",
        bed_levelling: o.bedLeveling,
        flow_cali: o.flowCalibration,
        vibration_cali: o.vibrationCalibration,
        layer_inspect: true,
        use_ams: o.useAms,
        ams_mapping: o.amsMapping ?? (o.useAms ? [0] : [254]),
      },
    },
    opts,
  );
}
