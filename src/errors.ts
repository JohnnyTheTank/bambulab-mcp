/** Errors whose message is safe and useful to show to the model, and the redaction of secrets. */

/** An error whose message is safe and useful to show to the model as a tool error. */
export class UserError extends Error {
  override name = "UserError";
}

/**
 * Removes access codes from a text: in URLs (`rtsps://bblp:CODE@host`) and every literal occurrence
 * of the codes given. Applied to every message that can contain one (ffmpeg's stderr, MQTT errors).
 */
export function redact(text: string, secrets: (string | undefined)[] = []): string {
  let out = text.replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^:/\s@]+:)[^@\s/]+@/gi, "$1***@");
  for (const secret of secrets) {
    if (secret && secret.length >= 4) out = out.split(secret).join("***");
  }
  return out;
}

/** 0502-4007, sent together with HMS 0500-0500-0001-0007 "MQTT Command verification failed". */
export const VERIFICATION_FAILED = 0x05024007;

export const isAccessError = (message: string) =>
  /not authori[sz]ed|bad user ?name or password|^530|login (incorrect|failed)/i.test(message);

export const isUnreachable = (message: string) =>
  /ECONNREFUSED|EHOSTUNREACH|EHOSTDOWN|ENETUNREACH|ETIMEDOUT|ENOTFOUND|connack timeout|not reachable|Timeout \(control socket\)/i.test(
    message,
  );

/**
 * Turns a low-level connection error into a message that says what to do. The access code never
 * appears in it.
 */
export function explainPrinterError(
  name: string,
  printer: { host: string; access_code?: string },
  printersFile: string,
  error: unknown,
): string {
  const message = redact(String((error as Error)?.message ?? error), [printer.access_code]);
  if ((error as { code?: unknown })?.code === VERIFICATION_FAILED)
    return `${name}: the printer refused the command, nothing was done. Its firmware takes commands only from Bambu Lab's own software unless LAN Only Mode and Developer Mode are switched on at the printer (Settings → Network / WLAN), which cuts it off from the Bambu cloud and Handy. Status, camera and files work without. Otherwise the user does it on the printer or in Bambu Studio (open_in_bambu_studio opens a sliced file there).`;
  if ((error as Error)?.name === "IdentityError") return `${name}: ${message}`;
  if (/certificate|self.signed/i.test(message))
    return `${name}: the device at ${printer.host} could not prove with a certificate from Bambu Lab that it is this printer, so the access code was not sent.`;
  if (isAccessError(message)) {
    return `${name}: the printer rejected the access code. Read the current code on the printer's screen (Settings → LAN only / WLAN) and update "access_code" in ${printersFile}.`;
  }
  if (/^550/.test(message)) return `${name}: the printer has no such file or folder.`;
  if (isUnreachable(message)) {
    if ((error as { notHeard?: boolean }).notHeard)
      return `${name}: no answer from ${printer.host}, and the printer does not announce itself on this network. It is probably off, asleep or on another network.`;
    return `${name}: no answer from ${printer.host}. The printer may be off, asleep or on another network; check "host" in ${printersFile}.`;
  }
  return `${name}: ${message}`;
}
