import { execFileSync } from "node:child_process";
import { createSocket } from "node:dgram";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { explainPrinterError } from "../../src/errors.js";
import { isLocalAddress, listenForPrinters, parseAnnouncement } from "../../src/printer/discover.js";
import { IdentityError, printerTls, verifyIdentity } from "../../src/printer/identity.js";
import { ConnectionLostError } from "../../src/printer/mqtt.js";
import { Relocator, SEARCH_PAUSE_MS } from "../../src/printer/relocate.js";
import type { PrinterEntry } from "../../src/printers.js";

/** As an A1 mini sends it (serial number, address and name changed). */
const notify = (over: Record<string, string> = {}) => {
  const fields = {
    HOST: "239.255.255.250:1900",
    Server: "UPnP/1.0",
    Location: "192.168.1.77",
    NT: "urn:bambulab-com:device:3dprinter:1",
    USN: "0300AB123456789",
    "Cache-Control": "max-age=1800",
    "DevModel.bambu.com": "N1",
    "DevName.bambu.com": "Mini",
    "DevSignal.bambu.com": "-74",
    ...over,
  };
  return `NOTIFY * HTTP/1.1\r\n${Object.entries(fields)
    .map(([k, v]) => `${k}: ${v}\r\n`)
    .join("")}\r\n`;
};

describe("announcements", () => {
  it("reads serial number, address, model and name", () => {
    expect(parseAnnouncement(notify())).toEqual({
      serial: "0300AB123456789",
      host: "192.168.1.77",
      model: "A1 mini",
      name: "Mini",
    });
    expect(parseAnnouncement(notify({ "DevModel.bambu.com": "Z9" }))).not.toHaveProperty("model");
  });

  it("ignores other devices and nonsense", () => {
    // Only the exact field counts, and a second one does not replace the first.
    const decoy = notify().replace("DevName.bambu.com: Mini", "DevNameXbambu.com: Other");
    expect(parseAnnouncement(decoy)).not.toHaveProperty("name");
    expect(parseAnnouncement(`${notify().trimEnd()}\r\nLocation: 192.168.1.66\r\n`)!.host).toBe(
      "192.168.1.77",
    );
    expect(parseAnnouncement(notify({ NT: "urn:schemas-upnp-org:device:Basic:1" }))).toBeUndefined();
    expect(parseAnnouncement(notify({ USN: "a b; rm" }))).toBeUndefined();
    expect(parseAnnouncement(notify({ Location: "8.8.8.8" }))).toBeUndefined();
    expect(parseAnnouncement(notify({ Location: "evil.example" }))).toBeUndefined();
    expect(parseAnnouncement("")).toBeUndefined();
    const long = parseAnnouncement(notify({ "DevName.bambu.com": `\u001b[31m${"x".repeat(500)}` }));
    expect(long!.name).toMatch(/^\[31mx+$/);
    expect(long!.name!.length).toBe(60);
  });

  it("knows local addresses", () => {
    for (const a of ["10.0.0.1", "172.16.0.1", "172.31.9.9", "192.168.0.2", "169.254.1.1", "100.64.0.1"])
      expect(isLocalAddress(a), a).toBe(true);
    for (const a of ["127.0.0.1", "172.32.0.1", "192.169.0.1", "100.128.0.1", "::1", "host"])
      expect(isLocalAddress(a), a).toBe(false);
  });

  it("listens until the wanted printer is heard, or the time is up", async () => {
    // A free port, so a printer on this network does not disturb the test.
    const probe = createSocket("udp4");
    await new Promise<void>((r) => probe.bind(0, "127.0.0.1", r));
    const { port } = probe.address();
    await new Promise<void>((r) => probe.close(() => r()));
    const sender = createSocket("udp4");
    const timer = setInterval(() => {
      for (const m of ["junk", notify({ USN: "0390000000001" }), notify()]) sender.send(m, port, "127.0.0.1");
    }, 30);
    try {
      const began = Date.now();
      const found = await listenForPrinters({ serial: "0300AB123456789", timeoutMs: 5000, ports: [port] });
      expect(Date.now() - began).toBeLessThan(3000);
      expect(found.map((f) => f.serial)).toContain("0300AB123456789");
      const all = await listenForPrinters({ timeoutMs: 200, ports: [port] });
      expect(all.map((f) => f.serial).sort()).toEqual(["0300AB123456789", "0390000000001"]);
    } finally {
      clearInterval(timer);
      sender.close();
    }
    const stop = AbortSignal.abort();
    await expect(listenForPrinters({ signal: stop, ports: [port] })).rejects.toThrow(/cancelled/);
  });
});

const hasOpenssl = (() => {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasOpenssl)("identity", () => {
  let dir: string;
  const file = (name: string) => path.join(dir, name);
  const pem = (name: string) => readFileSync(file(name), "utf8");
  beforeAll(() => {
    // Made here, so no private key is in the repository.
    dir = mkdtempSync(path.join(os.tmpdir(), "bambulab-mcp-v2-cert-"));
    const openssl = (...args: string[]) => execFileSync("openssl", args, { stdio: "ignore" });
    writeFileSync(
      file("ca.cnf"),
      "[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=Test CA\n[v3]\nbasicConstraints=critical,CA:TRUE\n",
    );
    writeFileSync(file("leaf.cnf"), "[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=SERIAL0001\n");
    openssl(
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      file("ca.key"),
      "-out",
      file("ca.pem"),
      "-days",
      "2",
      "-config",
      file("ca.cnf"),
    );
    openssl(
      "req",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      file("leaf.key"),
      "-out",
      file("leaf.csr"),
      "-config",
      file("leaf.cnf"),
    );
    openssl(
      "x509",
      "-req",
      "-in",
      file("leaf.csr"),
      "-CA",
      file("ca.pem"),
      "-CAkey",
      file("ca.key"),
      "-CAcreateserial",
      "-out",
      file("leaf.pem"),
      "-days",
      "2",
    );
  }, 30_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("accepts only the printer with that serial number and Bambu Lab's signature", async () => {
    let received = 0;
    const server = tls.createServer({ key: pem("leaf.key"), cert: pem("leaf.pem") }, (socket) => {
      socket.on("data", (d) => {
        received += d.length;
      });
      socket.on("error", () => undefined);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    try {
      const ca = [pem("ca.pem")];
      await verifyIdentity("127.0.0.1", "SERIAL0001", { port, ca });
      await expect(verifyIdentity("127.0.0.1", "SERIAL0002", { port, ca })).rejects.toThrow(IdentityError);
      // The right name, but not signed by Bambu Lab.
      await expect(verifyIdentity("127.0.0.1", "SERIAL0001", { port })).rejects.toThrow(IdentityError);
      expect(received).toBe(0);
    } finally {
      server.close();
    }
    const refused = verifyIdentity("127.0.0.1", "SERIAL0001", { port, timeoutMs: 1000 });
    await expect(refused).rejects.not.toBeInstanceOf(IdentityError);
  });

  it("is strict only for an address the server found", () => {
    expect(printerTls({ serial: "S" })).toEqual({ rejectUnauthorized: false });
    expect(printerTls({ serial: "S", strictTls: true })).toMatchObject({ rejectUnauthorized: true });
  });
});

describe("a printer with a new address", () => {
  const p: PrinterEntry = { name: "a1", host: "192.168.1.50", serial: "SERIAL0001", access_code: "SECRET" };
  const unreachable = () => new Error("connect EHOSTUNREACH 192.168.1.50:8883");
  function setup(at: string | undefined, verify: () => Promise<void> = async () => undefined) {
    const s = { at, now: 0, listened: 0, calls: [] as { host: string; strict: boolean }[] };
    const relocator = new Relocator({
      listen: async () => {
        s.listened++;
        return s.at ? [{ serial: p.serial, host: s.at }] : [];
      },
      verify,
      now: () => s.now,
    });
    /** The printer answers at `s.at` only. */
    const call = (entry = p) =>
      relocator.run(entry, undefined, async (q) => {
        s.calls.push({ host: q.host, strict: q.strictTls === true });
        if (q.host !== s.at) throw unreachable();
        return "ok";
      });
    return { s, relocator, call };
  }

  it("is found, used from then on, and followed again", async () => {
    const { s, relocator, call } = setup("192.168.1.77");
    expect(await call()).toBe("ok");
    expect(s.calls).toEqual([
      { host: "192.168.1.50", strict: false },
      { host: "192.168.1.77", strict: true },
    ]);
    expect(relocator.movedTo(p)).toBe("192.168.1.77");
    await call();
    expect(s.listened).toBe(1);
    expect(s.calls.at(-1)!.host).toBe("192.168.1.77");
    // Off for a moment, right after the search: the new address is not forgotten.
    s.at = undefined;
    await expect(call()).rejects.toThrow();
    expect(relocator.movedTo(p)).toBe("192.168.1.77");
    // Back at the address in the list.
    s.at = "192.168.1.50";
    s.now += SEARCH_PAUSE_MS;
    expect(await call()).toBe("ok");
    expect(relocator.movedTo(p)).toBeUndefined();
    // Another address in the list counts again.
    expect(relocator.movedTo({ ...p, host: "192.168.1.60" })).toBeUndefined();
  });

  it("gets no access code when it cannot prove who it is", async () => {
    const { s, relocator, call } = setup("192.168.1.66", async () => {
      throw new IdentityError("self-signed certificate");
    });
    const error = await call().catch((e: Error) => e);
    expect(error).toBeInstanceOf(IdentityError);
    expect(explainPrinterError("a1", p, "/f", error)).toMatch(/192\.168\.1\.66.*access code was not sent/);
    expect(s.calls.map((c) => c.host)).toEqual(["192.168.1.50"]);
    expect(relocator.movedTo(p)).toBeUndefined();
  });

  it("is not searched on every call when it is off", async () => {
    const { s, call } = setup(undefined);
    const error = await call().catch((e: Error) => e);
    expect(explainPrinterError("a1", p, "/f", error)).toMatch(/does not announce itself on this network/);
    await expect(call()).rejects.toThrow(/EHOSTUNREACH/);
    expect(s.listened).toBe(1);
    s.now += SEARCH_PAUSE_MS;
    await expect(call()).rejects.toThrow();
    expect(s.listened).toBe(2);
  });

  it("never repeats a command that may have arrived, or an error of another kind", async () => {
    const { s, relocator } = setup("192.168.1.77");
    for (const error of [
      new ConnectionLostError("the connection broke: read ETIMEDOUT"),
      new Error("550 no"),
    ])
      await expect(relocator.run(p, undefined, async () => Promise.reject(error))).rejects.toBe(error);
    expect(s.listened).toBe(0);
  });
});
