import { once } from "node:events";
import { fixtureCertificate } from "./tls-certificate.ts";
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
  const { key, cert } = await fixtureCertificate(
    ...(second ? [host, secondHost] : [host]),
  );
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
