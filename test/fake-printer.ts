/**
 * A printer on this computer that speaks the real protocols: MQTT, the camera port and FTPS, all over
 * TLS on free ports. It knows just enough for the server's own code to run against real sockets.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo, Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import tls, { type TLSSocket } from "node:tls";
import * as mqttPacket from "mqtt-packet";
import type { RawReport } from "../src/printer/status.js";
import type { PrinterEntry } from "../src/printers.js";

export const hasOpenssl = (() => {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

/** Made when the test runs, so no private key is in the repository. */
export function selfSigned(): { key: string; cert: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "bambulab-mcp-v2-tls-"));
  try {
    const [key, cert, config] = ["key.pem", "cert.pem", "cert.cnf"].map((name) => path.join(dir, name)) as [
      string,
      string,
      string,
    ];
    // A file instead of -subj "/CN=…", which Git's openssl on Windows can take for a path.
    writeFileSync(config, "[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=FAKE0001\n");
    const files = ["-config", config, "-keyout", key, "-out", cert];
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", ...files], {
      stdio: "ignore",
    });
    return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const CODE = "SECRET99";
type Message = Record<string, Record<string, unknown> | undefined>;

export interface FakeDevice {
  printer: PrinterEntry;
  /** Answers a message on the request topic; `send` publishes on the report topic. */
  onRequest: (message: Message, send: (answer: object) => void, socket: Socket) => void;
  /** MQTT connections so far. */
  connections: number;
  /** Messages on the request topic. */
  requests: Message[];
  /** What the camera port does after a correct login. */
  onCamera: (socket: Socket) => void;
  /** Files on the SD card by path. */
  card: Map<string, Buffer>;
  /** Transfers stop after so many bytes and wait. */
  stallAfter?: number;
  /** Closes the connections and takes no new ones on the MQTT port. */
  unplug(): Promise<void>;
  close(): Promise<void>;
}

export async function fakeDevice(credentials: { key: string; cert: string }): Promise<FakeDevice> {
  const open = new Set<Socket>();
  const servers: tls.Server[] = [];
  const serve = async (onSocket: (socket: TLSSocket) => void) => {
    const server = tls.createServer(credentials, (socket) => {
      open.add(socket);
      socket.on("close", () => open.delete(socket));
      // Clients that hang up in the middle are part of the tests.
      socket.on("error", () => undefined);
      onSocket(socket);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { server, port: (server.address() as AddressInfo).port };
  };
  const shut = (server: tls.Server) => new Promise<void>((resolve) => server.close(() => resolve()));

  const device: FakeDevice = {
    printer: { name: "fake", host: "127.0.0.1", serial: "FAKE0001", access_code: CODE },
    onRequest: () => undefined,
    connections: 0,
    requests: [],
    onCamera: () => undefined,
    card: new Map(),
    unplug: async () => {
      for (const socket of mqttSockets) socket.destroy();
      await shut(mqtt.server);
    },
    close: async () => {
      for (const socket of open) socket.destroy();
      await Promise.all(servers.map((s) => (s.listening ? shut(s) : undefined)));
    },
  };

  const mqttSockets = new Set<Socket>();
  const mqtt = await serve((socket) => {
    device.connections += 1;
    mqttSockets.add(socket);
    socket.on("close", () => mqttSockets.delete(socket));
    const send = (packet: mqttPacket.Packet) => {
      if (!socket.destroyed) socket.write(mqttPacket.generate(packet));
    };
    const publish = (message: object) =>
      send({
        cmd: "publish",
        topic: `device/${device.printer.serial}/report`,
        payload: JSON.stringify(message),
        qos: 0,
        dup: false,
        retain: false,
      });
    const parser = mqttPacket.parser();
    parser.on("packet", (packet: mqttPacket.Packet) => {
      if (packet.cmd === "connect") {
        const welcome = packet.username === "bblp" && String(packet.password) === CODE;
        send({ cmd: "connack", returnCode: welcome ? 0 : 5, sessionPresent: false });
        if (!welcome) socket.end();
      } else if (packet.cmd === "subscribe") {
        send({ cmd: "suback", messageId: packet.messageId, granted: [0] });
      } else if (packet.cmd === "pingreq") send({ cmd: "pingresp" });
      else if (packet.cmd === "publish") {
        if (packet.topic !== `device/${device.printer.serial}/request`) return;
        const message = JSON.parse(String(packet.payload)) as Message;
        device.requests.push(message);
        device.onRequest(message, publish, socket);
      }
    });
    socket.on("data", (data: Buffer) => parser.parse(data));
  });

  const camera = await serve((socket) => {
    socket.once("data", (login: Buffer) => {
      const code = login.subarray(48, 80).toString("ascii").replace(/\0+$/, "");
      const user = login.subarray(16, 48).toString("ascii").replace(/\0+$/, "");
      if (login.length !== 80 || user !== "bblp" || code !== CODE) return socket.end();
      device.onCamera(socket);
    });
  });

  const ftps = await serve((control) => {
    const reply = (line: string) => control.write(`${line}\r\n`);
    let pending: Promise<TLSSocket> | undefined;
    /** Runs a transfer over the data connection the client opens. */
    const transfer = async (use: (data: TLSSocket) => Promise<void> | void) => {
      const data = await pending!;
      reply("150 Here it comes");
      await use(data);
    };
    const passive = async () => {
      let connected = (_: TLSSocket) => {};
      pending = new Promise((resolve) => {
        connected = resolve;
      });
      const { server, port } = await serve((data) => {
        server.close();
        connected(data);
      });
      return port;
    };
    const listing = (folder: string) => {
      const base = folder.endsWith("/") ? folder : `${folder}/`;
      const names = new Map<string, string>();
      for (const [file, data] of device.card) {
        if (!file.startsWith(base)) continue;
        const [first, ...rest] = file.slice(base.length).split("/") as [string, ...string[]];
        names.set(
          first,
          rest.length
            ? `drwxr-xr-x 2 root root 4096 Dec 05 2024 ${first}`
            : `-rw-r--r-- 1 root root ${data.length} Dec 05 2024 ${first}`,
        );
      }
      return [...names.values()].map((line) => `${line}\r\n`).join("");
    };
    let name = "";
    const handle = async (line: string) => {
      const [command = "", ...rest] = line.split(" ");
      const arg = rest.join(" ");
      switch (command.toUpperCase()) {
        case "USER":
          name = arg;
          return reply("331 Password please");
        case "PASS":
          return reply(name === "bblp" && arg === CODE ? "230 Welcome" : "530 Login incorrect");
        case "EPSV":
          return reply(`229 Entering Extended Passive Mode (|||${await passive()}|)`);
        case "PASV": {
          const port = await passive();
          return reply(`227 Entering Passive Mode (127,0,0,1,${port >> 8},${port & 255})`);
        }
        case "LIST":
          return transfer((data) => {
            data.end(listing(arg.replace(/^-a\s*/, "") || "/"));
            reply("226 Done");
          });
        case "RETR": {
          const file = device.card.get(arg);
          if (!file) return reply("550 No such file");
          return transfer((data) => {
            if (device.stallAfter !== undefined) return void data.write(file.subarray(0, device.stallAfter));
            data.end(file);
            reply("226 Done");
          });
        }
        case "STOR":
          return transfer(async (data) => {
            const chunks: Buffer[] = [];
            device.card.set(arg, Buffer.alloc(0));
            data.on("data", (chunk: Buffer) => {
              chunks.push(chunk);
              device.card.set(arg, Buffer.concat(chunks));
              if (device.stallAfter !== undefined && device.card.get(arg)!.length >= device.stallAfter)
                data.pause();
            });
            data.on("end", () => reply("226 Done"));
          });
        case "DELE":
          return reply(device.card.delete(arg) ? "250 Gone" : "550 No such file");
        case "PWD":
          return reply('257 "/"');
        case "QUIT":
          return reply("221 Bye");
        default:
          // TYPE, STRU, PBSZ, PROT, OPTS, CWD, MKD: nothing to do here.
          return reply(command.toUpperCase() === "FEAT" ? "211 No features" : "200 Fine");
      }
    };
    reply("220 Fake printer");
    let text = "";
    control.on("data", (chunk) => {
      text += chunk;
      const lines = text.split("\r\n");
      text = lines.pop()!;
      for (const line of lines) void handle(line);
    });
  });

  device.printer.ports = { mqtt: mqtt.port, camera: camera.port, ftps: ftps.port };
  return device;
}

/** A full report has more than 20 fields; this fills up a short one. */
export const fullReport = (report: RawReport): RawReport => ({
  ...Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`field_${i}`, i])),
  gcode_state: "RUNNING",
  ...report,
});
