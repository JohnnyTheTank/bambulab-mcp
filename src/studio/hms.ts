/**
 * What a printer's error codes mean. Bambu Studio ships the texts per printer series (named after
 * the first three characters of the serial number) and downloads newer ones into its data folder:
 *
 *   <resources>/hms/hms_en_093.json, <data folder>/hms/cloud/hms_en_039.json
 *   { "data": { "device_hms":   { "en": [ { "ecode": "0300010000010007", "intro": "…" } ] },
 *               "device_error": { "en": [ { "ecode": "05004003",         "intro": "…" } ] } } }
 *
 * Without Bambu Studio, or for a code it does not know, the code is shown alone.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import type { ErrorText } from "../printer/status.js";
import type { StudioLocation } from "./locate.js";

type Texts = { hms: Map<string, string>; print: Map<string, string> };

/** Longer than any of Bambu's texts; a file changed by hand cannot flood the result. */
const MAX_TEXT = 500;

const normalized = (code: string) => code.replace(/[^0-9a-f]/gi, "").toUpperCase();

function entries(section: unknown): Map<string, string> {
  const out = new Map<string, string>();
  const list = (section as { en?: unknown } | undefined)?.en;
  if (!Array.isArray(list)) return out;
  for (const item of list as { ecode?: unknown; intro?: unknown }[]) {
    if (typeof item?.ecode !== "string" || typeof item.intro !== "string") continue;
    const text = item.intro.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);
    if (text) out.set(normalized(item.ecode), text);
  }
  return out;
}

export function parseHmsFile(json: string): Texts {
  const data = (JSON.parse(json) as { data?: Record<string, unknown> } | null)?.data ?? {};
  return { hms: entries(data.device_hms), print: entries(data.device_error) };
}

/** The files that can hold a printer's texts, the newest source first. */
export function hmsFiles(location: Pick<StudioLocation, "systemPresets" | "userPresets">, serial: string) {
  const series = serial.slice(0, 3).toUpperCase();
  if (!/^[0-9A-Z]{3}$/.test(series)) return [];
  const data = path.join(path.dirname(location.userPresets), "hms");
  const file = `hms_en_${series}.json`;
  return [
    path.join(data, "cloud", file),
    path.join(data, "local", file),
    path.join(location.systemPresets, "..", "..", "hms", file),
  ];
}

export class HmsTexts {
  private cache = new Map<string, Texts | undefined>();

  constructor(private location: Pick<StudioLocation, "systemPresets" | "userPresets">) {}

  private read(file: string): Texts | undefined {
    if (!this.cache.has(file)) {
      let texts: Texts | undefined;
      try {
        texts = parseHmsFile(readFileSync(file, "utf8"));
      } catch {
        // Missing or not readable: the next source may know the code.
      }
      this.cache.set(file, texts);
    }
    return this.cache.get(file);
  }

  /** The lookup for one printer. */
  forSerial(serial: string): ErrorText {
    const files = hmsFiles(this.location, serial);
    return (kind, code) => {
      const key = normalized(code);
      for (const file of files) {
        const text = this.read(file)?.[kind].get(key);
        if (text) return text;
      }
      return undefined;
    };
  }
}
