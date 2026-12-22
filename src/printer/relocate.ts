/**
 * Follows a printer to a new address. Routers hand out addresses anew, and the one in the printer
 * list then leads nowhere or to another device. When a printer does not answer, or something there
 * refuses the access code, this listens for the printer's own message (discover.ts), checks that the
 * device at the new address really is the printer (identity.ts) and repeats the call there. The new
 * address is kept until the server ends; the printer list is the user's and is not written.
 */
import { isAccessError, isUnreachable } from "../errors.js";
import type { PrinterEntry } from "../printers.js";
import type { Announcement } from "./discover.js";
import { IdentityError } from "./identity.js";
import { ConnectionLostError } from "./mqtt.js";

/** After a search, the same printer is not searched again for this long: one that is off stays quick to report. */
export const SEARCH_PAUSE_MS = 60_000;

export interface RelocatorDeps {
  listen: (opts: { serial: string; signal?: AbortSignal }) => Promise<Announcement[]>;
  verify: (host: string, serial: string) => Promise<void>;
  now?: () => number;
}

const mayHaveMoved = (error: unknown) => {
  if (error instanceof ConnectionLostError) return false;
  const message = String((error as Error)?.message ?? error);
  return isUnreachable(message) || isAccessError(message) || /timed? ?out/i.test(message);
};

export class Relocator {
  /** By serial number: the address in the list it replaces, and the new one. */
  private moved = new Map<string, { from: string; to: string }>();
  private searched = new Map<string, { at: number; heard: boolean }>();

  constructor(private deps: RelocatorDeps) {}

  /** The address in use when it is not the one in the printer list. */
  movedTo(p: PrinterEntry): string | undefined {
    const known = this.moved.get(p.serial);
    // The user has changed the list since: that address counts again.
    return known?.from === p.host ? known.to : undefined;
  }

  /** Runs a call against the printer, and once more at its new address when it has moved. */
  async run<T>(p: PrinterEntry, signal: AbortSignal | undefined, call: (p: PrinterEntry) => Promise<T>) {
    const known = this.movedTo(p);
    const tried = known ?? p.host;
    try {
      return await call(known ? { ...p, host: known, strictTls: true } : p);
    } catch (error) {
      if (signal?.aborted || !mayHaveMoved(error)) throw error;
      const host = await this.search(p, signal);
      if (!host || host === tried) {
        if (this.searched.get(p.serial)?.heard === false) Object.assign(error as Error, { notHeard: true });
        throw error;
      }
      try {
        await this.deps.verify(host, p.serial);
      } catch (e) {
        if (!(e instanceof IdentityError)) throw error;
        throw new IdentityError(
          `no answer from ${tried}. A device at ${host} says it is this printer but could not prove it with a certificate from Bambu Lab, so the access code was not sent there. If ${host} is the address on the printer's screen, enter it as "host" in the printer list.`,
        );
      }
      if (host === p.host) this.moved.delete(p.serial);
      else this.moved.set(p.serial, { from: p.host, to: host });
      return call({ ...p, host, strictTls: true });
    }
  }

  private async search(p: PrinterEntry, signal?: AbortSignal): Promise<string | undefined> {
    const now = this.deps.now ?? Date.now;
    const last = this.searched.get(p.serial);
    if (last && now() - last.at < SEARCH_PAUSE_MS) return undefined;
    let heard: Announcement | undefined;
    try {
      heard = (await this.deps.listen({ serial: p.serial, signal })).find((a) => a.serial === p.serial);
    } catch (e) {
      if ((e as Error)?.name === "AbortError") throw e;
      // Listening is not possible here: the first error says enough.
      return undefined;
    }
    this.searched.set(p.serial, { at: now(), heard: heard !== undefined });
    return heard?.host;
  }
}
