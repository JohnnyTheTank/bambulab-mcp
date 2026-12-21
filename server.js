#!/usr/bin/env node
/**
 * bambu-status-mcp: status, camera, SD card file list and chamber light for several
 * Bambu Lab printers on the LAN, and slicing for them with Bambu Studio (slicer.js).
 * It never starts, pauses, stops or changes a print.
 *
 * Printers come from a JSON file, by default ~/.config/bambu-status-mcp/printers.json
 * (override with BAMBU_PRINTERS_FILE):
 *
 *   { "a1": { "host": "192.168.1.50", "serial": "...", "access_code": "...",
 *             "model": "A1", "note": "0.4 mm nozzle", "nozzle_mm": 0.4, "plate": "Textured PEI Plate" } }
 *
 * The file is read again on every call, so a new access code needs no restart.
 * Adding or renaming a printer does: the names are part of the tool schema.
 *
 * The printer presents a self-signed certificate, so TLS verification is off for
 * all connections. Use this on a network you trust.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import mqtt from "mqtt";
import { Client as FtpClient } from "basic-ftp";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { PLATES, slice } from "./slicer.js";

const CONFIG_PATH =
  process.env.BAMBU_PRINTERS_FILE || join(homedir(), ".config", "bambu-status-mcp", "printers.json");

const ConfigSchema = z.record(
  z.string().regex(/^[a-z0-9_-]+$/, "printer names use a-z, 0-9, _ and -"),
  z.object({
    host: z.string().min(1),
    serial: z.string().min(1),
    access_code: z.string().min(1),
    model: z.string().optional(),
    note: z.string().optional(),
    nozzle_mm: z.number().positive().optional(),
    plate: z.enum(PLATES).optional(),
  }),
);

function loadPrinters() {
  let text;
  try {
    text = readFileSync(CONFIG_PATH, "utf8");
  } catch {
    throw new Error(
      `No printer list at ${CONFIG_PATH}. Create it as {"<name>": {"host": "...", "serial": "...", "access_code": "..."}}.`,
    );
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new Error(`${CONFIG_PATH} is not valid JSON: ${error.message}`);
  }
  const parsed = ConfigSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`${CONFIG_PATH}: ${issues}`);
  }
  if (Object.keys(parsed.data).length === 0) throw new Error(`${CONFIG_PATH} lists no printers.`);
  return parsed.data;
}

// ---------------------------------------------------------------- status (MQTT, port 8883)

const PUSHALL = { pushing: { sequence_id: "0", command: "pushall", version: 1, push_target: 1 } };

/**
 * Connects, asks for one full report and disconnects. Printers of the A1 and P1
 * series otherwise send only the fields that changed, so reports are merged until
 * a full one arrives. On a timeout, whatever arrived is returned as partial.
 */
function fetchReport(printer, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const report = {};
    let connected = false;
    let done = false;
    const client = mqtt.connect(`mqtts://${printer.host}:8883`, {
      username: "bblp",
      password: printer.access_code,
      rejectUnauthorized: false,
      reconnectPeriod: 0,
      connectTimeout: Math.min(4000, timeoutMs), // a printer on the LAN answers in well under a second
    });
    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      client.end(true);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      if (Object.keys(report).length > 0) finish(null, { report, partial: true });
      else finish(new Error(connected ? "connected, but the printer sent no report" : "not reachable"));
    }, timeoutMs);

    client.on("connect", () => {
      connected = true;
      client.subscribe(`device/${printer.serial}/report`, (error) => {
        if (error) return finish(error);
        client.publish(`device/${printer.serial}/request`, JSON.stringify(PUSHALL));
      });
    });
    client.on("message", (_topic, payload) => {
      let print;
      try {
        print = JSON.parse(payload.toString()).print;
      } catch {
        return;
      }
      if (!print || typeof print !== "object") return;
      Object.assign(report, print);
      const full = typeof print.gcode_state === "string" && Object.keys(print).length > 20;
      if (full) finish(null, { report, partial: false });
    });
    client.on("error", (error) => finish(error));
  });
}

/**
 * Switches the chamber light and waits for the printer to confirm it, either with
 * its answer to the command or with a report that shows the new state.
 */
function setLight(printer, on, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const mode = on ? "on" : "off";
    const sequenceId = String(Date.now() % 1_000_000_000);
    let connected = false;
    let done = false;
    const client = mqtt.connect(`mqtts://${printer.host}:8883`, {
      username: "bblp",
      password: printer.access_code,
      rejectUnauthorized: false,
      reconnectPeriod: 0,
      connectTimeout: Math.min(4000, timeoutMs),
    });
    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      client.end(true);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      if (connected) finish(null, { confirmed: false });
      else finish(new Error("not reachable"));
    }, timeoutMs);

    client.on("connect", () => {
      connected = true;
      client.subscribe(`device/${printer.serial}/report`, (error) => {
        if (error) return finish(error);
        const command = {
          system: {
            sequence_id: sequenceId, command: "ledctrl", led_node: "chamber_light", led_mode: mode,
            led_on_time: 500, led_off_time: 500, loop_times: 0, interval_time: 0,
          },
        };
        client.publish(`device/${printer.serial}/request`, JSON.stringify(command));
      });
    });
    client.on("message", (_topic, payload) => {
      let message;
      try {
        message = JSON.parse(payload.toString());
      } catch {
        return;
      }
      const answer = message.system;
      if (answer?.command === "ledctrl" && String(answer.sequence_id) === sequenceId) {
        const result = String(answer.result ?? "success").toLowerCase();
        if (result === "success") return finish(null, { confirmed: true });
        return finish(new Error(`the printer refused to switch the light (${answer.reason || result})`));
      }
      const lamp = message.print?.lights_report?.find?.((l) => l.node === "chamber_light");
      if (lamp?.mode === mode) finish(null, { confirmed: true });
    });
    client.on("error", (error) => finish(error));
  });
}

const ACTIVE_STATES = new Set(["PREPARE", "SLICING", "RUNNING", "PAUSE"]);
const SPEED_LEVELS = { 1: "silent", 2: "standard", 3: "sport", 4: "ludicrous" };
const STAGES = {
  0: "printing", 1: "auto bed leveling", 2: "preheating bed", 3: "sweeping XY mech mode",
  4: "changing filament", 5: "M400 pause", 6: "paused: filament runout", 7: "heating hotend",
  8: "calibrating extrusion", 9: "scanning bed surface", 10: "inspecting first layer",
  11: "identifying build plate", 12: "calibrating micro lidar", 13: "homing toolhead",
  14: "cleaning nozzle tip", 15: "checking extruder temperature", 16: "paused by user",
  17: "paused: front cover fell off", 18: "calibrating micro lidar", 19: "calibrating extrusion flow",
  20: "paused: nozzle temperature malfunction", 21: "paused: bed temperature malfunction",
  22: "unloading filament", 23: "paused: skipped step", 24: "loading filament",
  25: "calibrating motor noise", 26: "paused: AMS lost", 27: "paused: heat break fan too slow",
  28: "paused: chamber temperature control error", 29: "cooling chamber", 30: "paused by G-code",
  31: "motor noise showoff", 32: "paused: filament covers the nozzle", 33: "paused: cutter error",
  34: "paused: first layer error", 35: "paused: nozzle clog",
};

const hex4 = (n) => (n & 0xffff).toString(16).toUpperCase().padStart(4, "0");
const code8 = (n) => `${hex4(n >>> 16)}-${hex4(n)}`;
const temp = (now, target) => ({ now: Math.round(Number(now) * 10) / 10, target: Number(target) });

function filament(tray, slot, activeId) {
  if (!tray || !tray.tray_type) return null;
  const entry = { slot, type: tray.tray_type };
  if (tray.tray_sub_brands) entry.name = tray.tray_sub_brands;
  if (typeof tray.tray_color === "string" && tray.tray_color.length >= 6) entry.color = `#${tray.tray_color.slice(0, 6)}`;
  // Only spools with a Bambu RFID tag are measured; others report 0 or -1.
  const tagged = /[1-9a-f]/i.test(String(tray.tag_uid ?? ""));
  if (tagged && Number(tray.remain) >= 0) entry.remaining_percent = Number(tray.remain);
  if (activeId !== undefined && String(tray.id) === String(activeId)) entry.active = true;
  return entry;
}

/**
 * The spool outside the AMS. A printer always reports one, even with nothing on the
 * holder, so next to an AMS it only counts while the printer prints from it.
 */
function externalSpool(report) {
  const spool = { id: "254", ...report.vt_tray };
  const hasAms = (report.ams?.ams ?? []).length > 0;
  return !hasAms || String(report.ams?.tray_now) === String(spool.id) ? spool : undefined;
}

function summarize(r, partial) {
  const out = { state: typeof r.gcode_state === "string" ? r.gcode_state : "UNKNOWN" };
  const active = ACTIVE_STATES.has(out.state);
  if (partial) out.note = "The printer sent no full report in time; fields may be missing.";

  if (r.subtask_name) out[active ? "job" : "last_job"] = r.subtask_name;
  if (active) {
    if (STAGES[r.stg_cur]) out.stage = STAGES[r.stg_cur];
    if (r.mc_percent !== undefined) out.progress_percent = Number(r.mc_percent);
    if (r.total_layer_num) out.layer = `${r.layer_num ?? 0}/${r.total_layer_num}`;
    if (r.mc_remaining_time !== undefined) {
      out.remaining_min = Number(r.mc_remaining_time);
      out.finishes_at = new Date(Date.now() + out.remaining_min * 60000).toLocaleString("sv-SE").slice(0, 16);
    }
    if (SPEED_LEVELS[r.spd_lvl]) out.speed = SPEED_LEVELS[r.spd_lvl];
  }

  if (r.nozzle_temper !== undefined) out.nozzle_c = temp(r.nozzle_temper, r.nozzle_target_temper);
  if (r.bed_temper !== undefined) out.bed_c = temp(r.bed_temper, r.bed_target_temper);
  if (r.nozzle_diameter) out.nozzle = [`${r.nozzle_diameter} mm`, r.nozzle_type].filter(Boolean).join(" ");

  const filaments = [];
  const activeTray = r.ams?.tray_now;
  for (const unit of r.ams?.ams ?? []) {
    for (const tray of unit.tray ?? []) {
      const globalId = Number(unit.id) * 4 + Number(tray.id);
      const entry = filament({ ...tray, id: globalId }, `AMS ${Number(unit.id) + 1} slot ${Number(tray.id) + 1}`, activeTray);
      if (entry) filaments.push(entry);
    }
  }
  const external = filament(externalSpool(r), "external spool", activeTray);
  if (external) filaments.push(external);
  if (filaments.length > 0) out.filaments = filaments;

  const errors = [];
  if (Number(r.print_error) > 0) errors.push(`print error ${code8(Number(r.print_error))}`);
  for (const h of r.hms ?? []) errors.push(`HMS ${code8(Number(h.attr))}-${code8(Number(h.code))}`);
  if (errors.length > 0) out.errors = errors;

  const lamp = (r.lights_report ?? []).find((l) => l.node === "chamber_light");
  if (lamp) out.light = lamp.mode;
  if (r.wifi_signal) out.wifi = r.wifi_signal;
  return out;
}

/** What slicing needs from a report: the nozzle and the id of the spool the printer would print with. */
function slicingFacts(report) {
  const spools = [];
  for (const unit of report.ams?.ams ?? []) {
    for (const tray of unit.tray ?? []) {
      if (tray.tray_type) spools.push({ id: String(Number(unit.id) * 4 + Number(tray.id)), filamentId: tray.tray_info_idx });
    }
  }
  const external = externalSpool(report);
  if (external?.tray_type) spools.push({ id: String(external.id), filamentId: external.tray_info_idx });
  const active = spools.find((spool) => spool.id === String(report.ams?.tray_now));
  const loaded = active ?? (spools.length === 1 ? spools[0] : undefined);
  return {
    nozzle: Number(report.nozzle_diameter) || undefined,
    nozzleType: typeof report.nozzle_type === "string" ? report.nozzle_type : undefined,
    loadedFilamentId: loaded?.filamentId || undefined,
  };
}

// ---------------------------------------------------------------- camera (TLS, port 6000)

/** The 80-byte login the A1 and P1 cameras expect: user "bblp" and the access code. */
function cameraAuth(accessCode) {
  const auth = Buffer.alloc(80, 0);
  auth.writeUInt32LE(0x40, 0);
  auth.writeUInt32LE(0x3000, 4);
  auth.write("bblp", 16, 4, "ascii");
  auth.write(accessCode, 48, Math.min(32, Buffer.byteLength(accessCode, "ascii")), "ascii");
  return auth;
}

/** Reads one frame: a 16-byte header whose first 4 bytes are the JPEG size, then the JPEG. */
function fetchFrame(printer, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    let buffered = Buffer.alloc(0);
    let done = false;
    const socket = tls.connect({ host: printer.host, port: 6000, rejectUnauthorized: false }, () =>
      socket.write(cameraAuth(printer.access_code)),
    );
    const finish = (error, jpeg) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(jpeg);
    };
    const timer = setTimeout(() => finish(new Error("timed out waiting for a camera frame")), timeoutMs);

    socket.on("data", (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length < 16) return;
      const size = buffered.readUInt32LE(0);
      if (size <= 0 || size > 5_000_000) {
        return finish(new Error("the camera sent an unexpected header; the access code is probably wrong"));
      }
      if (buffered.length < 16 + size) return;
      const jpeg = buffered.subarray(16, 16 + size);
      if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return finish(new Error("the camera sent data that is not a JPEG"));
      finish(null, Buffer.from(jpeg));
    });
    socket.on("error", (error) => finish(error));
    socket.on("close", () =>
      finish(new Error("the camera closed the connection before sending a frame (wrong access code, or the camera is off)")),
    );
  });
}

// ---------------------------------------------------------------- files (FTPS, port 990)

const MAX_FILES_PER_FOLDER = 100;
/** Without a folder: the top level plus these folders, where prints and recordings are kept. */
const DEFAULT_FOLDERS = ["cache", "model", "timelapse"];

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const pad = (n) => String(n).padStart(2, "0");

/**
 * The printer lists dates as "Dec 05 22:28" (within the last year) or "Dec 05 2023",
 * which basic-ftp leaves unparsed. Returns a sortable time and the text to show.
 */
function listDate(entry) {
  const match = /^([A-Za-z]{3})\s+(\d{1,2})\s+(?:(\d{4})|(\d{1,2}):(\d{2}))$/.exec(String(entry.rawModifiedAt ?? "").trim());
  const month = match ? MONTHS.indexOf(match[1].toLowerCase()) : -1;
  if (month < 0) return { time: entry.modifiedAt?.getTime() ?? 0, text: entry.rawModifiedAt || undefined };
  const day = Number(match[2]);
  if (match[3]) {
    const year = Number(match[3]);
    return { time: new Date(year, month, day).getTime(), text: `${year}-${pad(month + 1)}-${pad(day)}` };
  }
  const [hour, minute] = [Number(match[4]), Number(match[5])];
  const now = new Date();
  let year = now.getFullYear();
  // No year means the last twelve months, so a date that would lie in the future is last year's.
  if (new Date(year, month, day, hour, minute).getTime() > now.getTime() + 86_400_000) year -= 1;
  return {
    time: new Date(year, month, day, hour, minute).getTime(),
    text: `${year}-${pad(month + 1)}-${pad(day)} ${pad(hour)}:${pad(minute)}`,
  };
}

/** Folders by name, then files newest first. */
function describeEntries(entries) {
  const folders = entries.filter((e) => e.isDirectory).sort((a, b) => a.name.localeCompare(b.name));
  const files = entries
    .filter((e) => !e.isDirectory)
    .map((entry) => ({ entry, when: listDate(entry) }))
    .sort((a, b) => b.when.time - a.when.time || a.entry.name.localeCompare(b.entry.name));
  const listed = [
    ...folders.map((entry) => ({ folder: entry.name })),
    ...files.map(({ entry, when }) => {
      const file = { name: entry.name, size_kb: Math.round(entry.size / 1024) };
      if (when.text) file.modified = when.text;
      return file;
    }),
  ].slice(0, MAX_FILES_PER_FOLDER);
  const hidden = entries.length - listed.length;
  if (hidden > 0) listed.push({ note: `${hidden} more entries not shown` });
  return listed;
}

/** Lists files on the printer's SD card over implicit FTPS. Nothing is read, written or deleted. */
async function listFiles(printer, folder) {
  const client = new FtpClient(10000);
  try {
    await client.access({
      host: printer.host,
      port: 990,
      user: "bblp",
      password: printer.access_code,
      secure: "implicit",
      // The host is needed so the data connection resumes the TLS session of the control connection.
      secureOptions: { rejectUnauthorized: false, host: printer.host },
    });
    if (folder) return { [folder]: describeEntries(await client.list(folder)) };
    const root = await client.list("/");
    const result = { "/": describeEntries(root) };
    for (const name of DEFAULT_FOLDERS) {
      if (root.some((entry) => entry.isDirectory && entry.name === name)) {
        result[`/${name}`] = describeEntries(await client.list(`/${name}`));
      }
    }
    return result;
  } finally {
    client.close();
  }
}

// ---------------------------------------------------------------- MCP server

function explain(name, printer, error) {
  const message = String(error?.message ?? error);
  if (/not authorized|bad user ?name or password/i.test(message)) {
    return `${name}: the printer rejected the access code. Read the current code on the printer's screen and update "access_code" in ${CONFIG_PATH}.`;
  }
  if (/^530|login (incorrect|failed)/i.test(message)) {
    return `${name}: the printer rejected the access code. Read the current code on the printer's screen and update "access_code" in ${CONFIG_PATH}.`;
  }
  if (/^550/.test(message)) return `${name}: the printer has no such folder.`;
  if (/ECONNREFUSED|EHOSTUNREACH|EHOSTDOWN|ENETUNREACH|ETIMEDOUT|ENOTFOUND|connack timeout|not reachable/i.test(message)) {
    return `${name}: no answer from ${printer.host}. The printer may be off or on another network.`;
  }
  return `${name}: ${message}`;
}

const failure = (text) => ({ content: [{ type: "text", text }], isError: true });

let startupPrinters = {};
let startupError = null;
try {
  startupPrinters = loadPrinters();
} catch (error) {
  startupError = error.message;
}
const names = Object.keys(startupPrinters);
const printerList = names
  .map((name) => {
    const { model, note } = startupPrinters[name];
    const details = [model, note].filter(Boolean).join(", ");
    return details ? `"${name}" (${details})` : `"${name}"`;
  })
  .join("; ");
const printerArg = names.length > 0 ? z.enum(names) : z.string();

const server = new McpServer(
  { name: "bambu-status", version: "1.0.0" },
  {
    instructions: startupError
      ? `Bambu printer status, camera, file list and light. Not configured yet: ${startupError}`
      : `Status, camera pictures, SD card file lists and the chamber light of the user's Bambu Lab printers: ${printerList}. ` +
        `It also slices models for them with Bambu Studio. This server cannot start, pause, stop or change a print, ` +
        `and it sends no file to a printer.`,
  },
);

server.registerTool(
  "printer_status",
  {
    title: "Printer status",
    description:
      `Live status of one printer or, without "printer", of all of them: state, job, progress, layer, ` +
      `remaining time, temperatures, nozzle, loaded filaments and errors. Printers: ${printerList || "none configured"}.`,
    inputSchema: {
      printer: printerArg.optional().describe("Which printer. Leave out for all printers."),
      full: z.boolean().optional().describe("Return the printer's whole raw report instead of the summary. Large; for debugging."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ printer, full }) => {
    let printers;
    try {
      printers = loadPrinters();
    } catch (error) {
      return failure(error.message);
    }
    const wanted = printer ? [printer] : Object.keys(printers);
    const unknown = wanted.filter((name) => !printers[name]);
    if (unknown.length > 0) return failure(`Unknown printer "${unknown[0]}". Configured: ${Object.keys(printers).join(", ")}.`);

    const entries = await Promise.all(
      wanted.map(async (name) => {
        try {
          const { report, partial } = await fetchReport(printers[name]);
          return [name, full ? report : summarize(report, partial)];
        } catch (error) {
          return [name, { error: explain(name, printers[name], error) }];
        }
      }),
    );
    return {
      content: [{ type: "text", text: JSON.stringify(Object.fromEntries(entries)) }],
      isError: entries.every(([, value]) => "error" in value),
    };
  },
);

server.registerTool(
  "camera_snapshot",
  {
    title: "Camera snapshot",
    description: `One current picture from a printer's built-in camera, as a JPEG. Printers: ${printerList || "none configured"}.`,
    inputSchema: { printer: printerArg.describe("Which printer.") },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ printer }) => {
    let printers;
    try {
      printers = loadPrinters();
    } catch (error) {
      return failure(error.message);
    }
    if (!printers[printer]) return failure(`Unknown printer "${printer}". Configured: ${Object.keys(printers).join(", ")}.`);
    try {
      const jpeg = await fetchFrame(printers[printer]);
      return {
        content: [
          { type: "image", data: jpeg.toString("base64"), mimeType: "image/jpeg" },
          { type: "text", text: `Camera of ${printer}, taken ${new Date().toLocaleString("sv-SE")}.` },
        ],
      };
    } catch (error) {
      return failure(explain(printer, printers[printer], error));
    }
  },
);

server.registerTool(
  "list_files",
  {
    title: "List files on the printer",
    description:
      `Files on a printer's SD card, newest first: name, size and date. Without "folder" it lists the top level ` +
      `and the folders ${DEFAULT_FOLDERS.join(", ")}. Printers: ${printerList || "none configured"}.`,
    inputSchema: {
      printer: printerArg.describe("Which printer."),
      folder: z
        .string()
        .regex(/^\/[^\0]*$/, "start the folder with /")
        .refine((value) => !value.split("/").includes(".."), "no .. in the folder")
        .optional()
        .describe('One folder to list instead, for example "/timelapse".'),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ printer, folder }) => {
    let printers;
    try {
      printers = loadPrinters();
    } catch (error) {
      return failure(error.message);
    }
    if (!printers[printer]) return failure(`Unknown printer "${printer}". Configured: ${Object.keys(printers).join(", ")}.`);
    try {
      return { content: [{ type: "text", text: JSON.stringify(await listFiles(printers[printer], folder)) }] };
    } catch (error) {
      return failure(explain(printer, printers[printer], error));
    }
  },
);

server.registerTool(
  "set_light",
  {
    title: "Switch the chamber light",
    description:
      `Switch a printer's chamber light on or off, for example before a camera picture in a dark room. ` +
      `Printers: ${printerList || "none configured"}.`,
    inputSchema: {
      printer: printerArg.describe("Which printer."),
      on: z.boolean().describe("true switches the light on, false off."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ printer, on }) => {
    let printers;
    try {
      printers = loadPrinters();
    } catch (error) {
      return failure(error.message);
    }
    if (!printers[printer]) return failure(`Unknown printer "${printer}". Configured: ${Object.keys(printers).join(", ")}.`);
    try {
      const { confirmed } = await setLight(printers[printer], on);
      const state = on ? "on" : "off";
      const text = confirmed
        ? `The light of ${printer} is ${state}.`
        : `Asked ${printer} to switch the light ${state}, but the printer did not confirm it. Check with printer_status or a camera picture.`;
      return { content: [{ type: "text", text }] };
    } catch (error) {
      return failure(explain(printer, printers[printer], error));
    }
  },
);

server.registerTool(
  "slice_model",
  {
    title: "Slice a model",
    description:
      `Slice a model (STL, 3MF, STEP or OBJ) for one printer with Bambu Studio and write a .gcode.3mf next to it. ` +
      `It slices for the nozzle the printer reports and, unless told otherwise, for its loaded filament, its plate and ` +
      `the standard process of that nozzle. Returns the presets used, the print time and the filament needed. ` +
      `It only writes the file; nothing is sent to the printer. Printers: ${printerList || "none configured"}.`,
    inputSchema: {
      printer: printerArg.describe("Which printer to slice for."),
      file: z.string().describe("Absolute path of the model."),
      process: z
        .string()
        .optional()
        .describe('Process preset by name, or a layer height in mm such as "0.16". Default: the standard preset of the nozzle.'),
      filament: z
        .string()
        .optional()
        .describe('Filament preset, product or material, such as "Bambu PETG HF" or "PETG". Default: the filament loaded in the printer.'),
      plate: z.enum(PLATES).optional().describe("Build plate. Default: the printer's plate from the printer list, else Textured PEI Plate."),
      settings: z
        .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
        .optional()
        .describe(
          'Process or filament settings to change, by Bambu Studio key, such as {"sparse_infill_density": "25%", "enable_support": true, "wall_loops": 3, "brim_type": "outer_only", "nozzle_temperature": 215}.',
        ),
      auto_orient: z.boolean().optional().describe("Let the slicer turn the model. Default false: it prints as modelled."),
      output: z.string().optional().describe("Where to write the result; has to end in .gcode.3mf. Default: next to the model."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ printer, file, process: processName, filament, plate, settings, auto_orient: autoOrient, output }) => {
    let printers;
    try {
      printers = loadPrinters();
    } catch (error) {
      return failure(error.message);
    }
    const target = printers[printer];
    if (!target) return failure(`Unknown printer "${printer}". Configured: ${Object.keys(printers).join(", ")}.`);
    if (!target.model) {
      return failure(`Add "model" for ${printer} in ${CONFIG_PATH}, as Bambu Studio names it, for example "A1" or "A1 mini".`);
    }

    const notes = [];
    let facts = {};
    try {
      facts = slicingFacts((await fetchReport(target, 5000)).report);
    } catch {
      notes.push(`${printer} did not answer, so the nozzle comes from the printer list and its loaded filament is unknown.`);
    }
    if (facts.nozzle && target.nozzle_mm && facts.nozzle !== target.nozzle_mm) {
      notes.push(`The printer reports a ${facts.nozzle} mm nozzle, the printer list says ${target.nozzle_mm} mm. Sliced for ${facts.nozzle} mm.`);
    }
    const nozzle = facts.nozzle ?? target.nozzle_mm;
    if (!nozzle) return failure(`${printer} did not answer and has no "nozzle_mm" in ${CONFIG_PATH}, so its nozzle is unknown.`);

    try {
      const summary = await slice({
        printerName: printer,
        model: target.model,
        nozzle,
        nozzleType: facts.nozzleType,
        loadedFilamentId: facts.loadedFilamentId,
        file,
        process: processName,
        filament,
        plate: plate ?? target.plate,
        settings,
        autoOrient,
        output,
      });
      if (notes.length > 0) summary.notes = [...notes, ...(summary.notes ?? [])];
      return { content: [{ type: "text", text: JSON.stringify(summary) }] };
    } catch (error) {
      return failure(error.message);
    }
  },
);

await server.connect(new StdioServerTransport());
