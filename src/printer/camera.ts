/**
 * One picture from a printer's camera.
 *
 * - A1 and P1 series: TLS on port 6000. An 80-byte login (user "bblp", the access code), then
 *   frames of a 16-byte header, whose first 4 bytes are the JPEG size, and the JPEG.
 * - X1, H2 and P2 series: RTSP over TLS on port 322 (`rtsps://bblp:<code>@<host>:322/streaming/live/1`),
 *   read with ffmpeg, which is started with an argument array, never through a shell. Its messages
 *   are redacted: the URL holds the access code.
 */
import { execFile } from "node:child_process";
import tls from "node:tls";
import { redact } from "../errors.js";
import type { PrinterConfig } from "../printers.js";
import { printerTls, verifyIdentity } from "./identity.js";
import { abortError } from "./mqtt.js";

/** The 80-byte login the A1 and P1 cameras expect. */
export function cameraAuth(accessCode: string): Buffer {
  const auth = Buffer.alloc(80, 0);
  auth.writeUInt32LE(0x40, 0);
  auth.writeUInt32LE(0x3000, 4);
  auth.write("bblp", 16, 4, "ascii");
  auth.write(accessCode, 48, Math.min(32, Buffer.byteLength(accessCode, "ascii")), "ascii");
  return auth;
}

export type FrameParse = { jpeg: Buffer } | { need: true } | { error: string };

/** Reads the first frame out of what the camera sent so far. */
export function parseFrame(buffered: Buffer): FrameParse {
  if (buffered.length < 16) return { need: true };
  const size = buffered.readUInt32LE(0);
  if (size <= 0 || size > 5_000_000) {
    return { error: "the camera sent an unexpected header; the access code is probably wrong" };
  }
  if (buffered.length < 16 + size) return { need: true };
  const jpeg = buffered.subarray(16, 16 + size);
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return { error: "the camera sent data that is not a JPEG" };
  return { jpeg: Buffer.from(jpeg) };
}

export function fetchFramePort6000(
  printer: PrinterConfig,
  { timeoutMs, signal }: { timeoutMs: number; signal?: AbortSignal },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    let buffered = Buffer.alloc(0);
    let done = false;
    const socket = tls.connect(
      { host: printer.host, port: printer.ports?.camera ?? 6000, ...printerTls(printer) },
      () => socket.write(cameraAuth(printer.access_code)),
    );
    const onAbort = () => finish(abortError());
    const finish = (error: Error | null, jpeg?: Buffer) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      if (error) reject(error);
      else resolve(jpeg!);
    };
    const timer = setTimeout(() => finish(new Error("timed out waiting for a camera frame")), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });

    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const parsed = parseFrame(buffered);
      if ("jpeg" in parsed) finish(null, parsed.jpeg);
      else if ("error" in parsed) finish(new Error(parsed.error));
    });
    socket.on("error", (error) => finish(error));
    socket.on("close", () =>
      finish(
        new Error(
          "the camera closed the connection before sending a frame (wrong access code, or the camera is off in the printer's settings)",
        ),
      ),
    );
  });
}

export function rtspUrl(printer: PrinterConfig): string {
  return `rtsps://bblp:${encodeURIComponent(printer.access_code)}@${printer.host}:322/streaming/live/1`;
}

export function ffmpegArgs(url: string): string[] {
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-rtsp_transport",
    "tcp",
    "-i",
    url,
    "-frames:v",
    "1",
    "-f",
    "image2pipe",
    "-vcodec",
    "mjpeg",
    "pipe:1",
  ];
}

export async function fetchFrameRtsp(
  printer: PrinterConfig,
  ffmpeg: string,
  { timeoutMs, signal }: { timeoutMs: number; signal?: AbortSignal },
): Promise<Buffer> {
  // ffmpeg cannot check the serial number in the certificate, so this does it right before.
  if (printer.strictTls) await verifyIdentity(printer.host, printer.serial, { port: 322 });
  return new Promise((resolve, reject) => {
    execFile(
      ffmpeg,
      ffmpegArgs(rtspUrl(printer)),
      { encoding: "buffer", timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024, signal, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          if (error.name === "AbortError") return reject(abortError());
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return reject(
              new Error(
                `ffmpeg was not found ("${ffmpeg}"). The camera of this model streams RTSP and needs ffmpeg: macOS \`brew install ffmpeg\`, Windows \`winget install ffmpeg\`, Linux your package manager; or set BAMBU_FFMPEG_PATH.`,
              ),
            );
          }
          const detail = redact(String(stderr ?? "").trim() || error.message, [printer.access_code]);
          return reject(
            new Error(
              (error as { killed?: boolean }).killed
                ? "timed out waiting for a camera frame over RTSP (is LAN Mode Liveview on in the printer's settings?)"
                : `ffmpeg could not read the RTSP stream: ${detail.slice(0, 400)}`,
            ),
          );
        }
        const jpeg = stdout as Buffer;
        if (jpeg.length < 2 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) {
          return reject(new Error("ffmpeg returned no JPEG from the RTSP stream"));
        }
        resolve(jpeg);
      },
    );
  });
}
