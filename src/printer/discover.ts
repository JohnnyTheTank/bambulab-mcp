/**
 * Finds printers on the local network. Bambu printers send a short UDP message (in the form of an
 * SSDP NOTIFY) every five seconds, in turns to port 2021 and 1990, with their serial number, address
 * and model. This only listens, and only while somebody is looking.
 *
 * Anybody on the network can send such a message: treat all of it as a hint (identity.ts).
 */
import { createSocket, type Socket } from "node:dgram";
import { isIPv4 } from "node:net";
import { abortError } from "./mqtt.js";

export const ANNOUNCE_PORTS = [2021, 1990];
const MULTICAST_GROUP = "239.255.255.250";
/** One round of messages takes five seconds. */
export const LISTEN_MS = 6500;

export interface Announcement {
  serial: string;
  host: string;
  /** As Bambu Studio names it, when the model code is known. */
  model?: string;
  /** The name the user gave the printer in Bambu Studio or Handy. */
  name?: string;
}

/** The model codes printers announce (Bambu Studio: resources/printers/<code>.json). */
const MODEL_CODES: Record<string, string> = {
  "3DPrinter-X1-Carbon": "X1 Carbon",
  "3DPrinter-X1": "X1",
  "BL-P001": "X1 Carbon",
  "BL-P002": "X1",
  C11: "P1P",
  C12: "P1S",
  C13: "X1E",
  N1: "A1 mini",
  N2S: "A1",
  N6: "X2D",
  N7: "P2S",
  N9: "A2L",
  N10: "H3C",
  N11: "P3C",
  O1C: "H2C",
  O1C2: "H2C",
  O1D: "H2D",
  O1E: "H2D Pro",
  O1S: "H2S",
};

/** 10/8, 172.16/12, 192.168/16, 169.254/16 and 100.64/10: a printer is never on a public address. */
export function isLocalAddress(host: string): boolean {
  if (!isIPv4(host)) return false;
  const [a, b] = host.split(".").map(Number) as [number, number];
  return (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

/** Reads one message; undefined when it is not from a Bambu printer or makes no sense. */
export function parseAnnouncement(message: string): Announcement | undefined {
  if (!/^NOTIFY /.test(message) || !message.includes("urn:bambulab-com:device:3dprinter")) return undefined;
  const fields = new Map<string, string>();
  for (const line of message.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    const key = line.slice(0, Math.max(0, colon)).trim().toLowerCase();
    if (key && !fields.has(key)) fields.set(key, line.slice(colon + 1).trim());
  }
  const serial = fields.get("usn");
  const host = fields.get("location")?.replace(/^https?:\/\//, "");
  if (!serial || !/^[A-Za-z0-9]{8,32}$/.test(serial) || !host || !isLocalAddress(host)) return undefined;
  const model = MODEL_CODES[fields.get("devmodel.bambu.com") ?? ""];
  const name = fields.get("devname.bambu.com")?.replace(/\p{C}/gu, "").slice(0, 60);
  return { serial, host, ...(model ? { model } : {}), ...(name ? { name } : {}) };
}

/**
 * Listens for `timeoutMs` and returns every printer heard, the latest message of each. With
 * `serial` it returns as soon as that printer was heard.
 */
export function listenForPrinters(
  opts: { serial?: string; timeoutMs?: number; signal?: AbortSignal; ports?: number[] } = {},
): Promise<Announcement[]> {
  const { serial, timeoutMs = LISTEN_MS, signal, ports = ANNOUNCE_PORTS } = opts;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const heard = new Map<string, Announcement>();
    const open = new Set<Socket>();
    let lastError: Error | undefined;
    const finish = (error?: Error) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      for (const socket of open) socket.close();
      open.clear();
      if (error) reject(error);
      else resolve([...heard.values()]);
    };
    const onAbort = () => finish(abortError());
    const timer = setTimeout(() => finish(), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    for (const port of ports) {
      // Bambu Studio listens on the same port.
      const socket = createSocket({ type: "udp4", reuseAddr: true });
      open.add(socket);
      socket.on("error", (error) => {
        if (!open.delete(socket)) return;
        socket.close();
        lastError = error;
        if (open.size === 0) finish(new Error(`cannot listen for printers: ${lastError.message}`));
      });
      socket.on("message", (data) => {
        const found = parseAnnouncement(data.toString("utf8"));
        if (!found || (!heard.has(found.serial) && heard.size >= 100)) return;
        heard.set(found.serial, found);
        if (serial && found.serial === serial) finish();
      });
      socket.bind(port, () => {
        try {
          socket.addMembership(MULTICAST_GROUP);
        } catch {
          // Broadcast messages arrive without it.
        }
      });
    }
  });
}
