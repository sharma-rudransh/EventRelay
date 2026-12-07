import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import https from "node:https";
import type { RequestListener, IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { Resolver } from "node:dns/promises";
import { vi } from "vitest";

// Generate the fixture identity per run. Trust it only on this loopback
// request; never change process-wide TLS validation or system trust.
export async function localTLS(
  handler: RequestListener,
  second?: RequestListener,
) {
  const host = "receiver.example.test";
  const address = "93.184.216.34";
  const secondHost = "other.example.test",
    secondAddress = "93.184.216.35";
  const gitOpenSSL = join(
    process.env.ProgramFiles ?? "C:\\Program Files",
    "Git",
    "usr",
    "bin",
    "openssl.exe",
  );
  const dir = await mkdtemp(join(tmpdir(), "relay-tls-"));
  let key: Buffer, cert: Buffer;
  try {
    execFileSync(
      process.platform === "win32" && existsSync(gitOpenSSL)
        ? gitOpenSSL
        : "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        `/CN=${host}`,
        "-addext",
        `subjectAltName=DNS:${host}${second ? ",DNS:" + secondHost : ""}`,
        "-keyout",
        "key.pem",
        "-out",
        "cert.pem",
      ],
      { cwd: dir, stdio: "ignore" },
    );
    [key, cert] = await Promise.all(
      ["key.pem", "cert.pem"].map((f) => readFile(join(dir, f))),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const server = https.createServer({ key, cert }, handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const other = second && https.createServer({ key, cert }, second);
  if (other) {
    other.listen(0, "127.0.0.1");
    await once(other, "listening");
  }
  const dns = vi
    .spyOn(Resolver.prototype, "resolve4")
    .mockImplementation((async (name: string) => [
      other && name === secondHost + "." ? secondAddress : address,
    ]) as Resolver["resolve4"]);
  const request = https.request;
  const dial = vi.spyOn(https, "request").mockImplementation(((
    options: https.RequestOptions,
    cb: (res: IncomingMessage) => void,
  ) => {
    // Assert the literal selected by production, then map just the fixture's
    // address to its private listener. No public connection is possible here.
    const targetPort =
      other && options.hostname === secondAddress
        ? (other.address() as AddressInfo).port
        : options.hostname === address
          ? port
          : null;
    if (!targetPort || options.port !== 443)
      throw new Error("unexpected fixture dial");
    return request(
      { ...options, hostname: "127.0.0.1", port: targetPort, ca: cert },
      cb,
    );
  }) as typeof https.request);
  return {
    host,
    secondHost,
    address,
    dns,
    dial,
    async close() {
      dns.mockRestore();
      dial.mockRestore();
      server.closeAllConnections();
      if (other) {
        other.closeAllConnections();
        await new Promise<void>((r) => other.close(() => r()));
      }
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
