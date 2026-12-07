import https from "node:https";
import { Resolver } from "node:dns/promises";
import { BlockList, isIPv4 } from "node:net";

// Positive operator host list plus public IPv4 unicast only. Do not consult
// proxies, OS search suffixes, AAAA, connection pools, or redirect locations.
const excluded = new BlockList();
for (const cidr of [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.31.196.0/24",
  "192.52.193.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "192.175.48.0/24",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
  "168.63.129.16/32",
]) {
  const [address, bits] = cidr.split("/");
  excluded.addSubnet(address, Number(bits), "ipv4");
}

export function receiverURL(input: unknown, hosts: ReadonlySet<string>) {
  if (
    typeof input !== "string" ||
    input.length > 2048 ||
    !/^https:\/\/[a-z0-9.-]+(?::443)?(?:\/[a-zA-Z0-9_./~-]*)?$/.test(input) ||
    /[\s\\]/.test(input) ||
    /\/\.{1,2}(?:\/|$)/.test(input)
  )
    return null;
  try {
    const url = new URL(input);
    if (
      !url.hostname.includes(".") ||
      isIPv4(url.hostname) ||
      !url.hostname
        .split(".")
        .every((label) =>
          /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
        ) ||
      !hosts.has(url.hostname)
    )
      return null;
    return url;
  } catch {
    return null;
  }
}

// Only verification reads are enabled in this milestone. No caller supplies
// arbitrary headers, credentials or request body. Reauthorize on every probe.
export async function readReceiverProof(
  input: string,
  hosts: ReadonlySet<string>,
): Promise<Buffer> {
  const url = receiverURL(input, hosts);
  if (!url) throw new Error("receiver unavailable");
  const resolver = new Resolver({ timeout: 1500, tries: 1 });
  const controller = new AbortController();
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    // Cancellation cleans up the transport; it need not deliver another event.
    deadline.reject(new Error("verification deadline"));
    controller.abort();
    resolver.cancel();
  }, 4000);
  try {
    return await Promise.race([deadline.promise, read(url)]);
  } catch {
    throw new Error("receiver unavailable");
  } finally {
    clearTimeout(timer);
  }

  async function read(target: URL): Promise<Buffer> {
    const addresses = await resolver.resolve4(target.hostname + ".");
    if (
      controller.signal.aborted ||
      !addresses.length ||
      addresses.some((ip) => !isIPv4(ip) || excluded.check(ip, "ipv4"))
    )
      throw new Error();
    return await new Promise<Buffer>((resolve, reject) => {
      // Dial the approved literal, while TLS authenticates the original
      // hostname. A changed DNS answer cannot change this connection.
      const req = https.request(
        {
          hostname: addresses[0],
          family: 4,
          port: 443,
          servername: target.hostname,
          rejectUnauthorized: true,
          minVersion: "TLSv1.2",
          agent: new https.Agent({ keepAlive: false, proxyEnv: {} }),
          path: target.pathname,
          method: "GET",
          headers: { Host: target.hostname, Accept: "text/plain" },
          maxHeaderSize: 8192,
          signal: controller.signal,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let bytes = 0;
          const refuse = () => {
            reject(new Error("unusable response"));
            req.destroy();
          };
          res.on("error", reject);
          res.once("close", () => reject(new Error("response closed")));
          if (
            res.statusCode !== 200 ||
            res.headers["content-encoding"] ||
            Number(res.headers["content-length"]) > 128
          ) {
            refuse();
            return;
          }
          res.on("data", (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > 128) {
              refuse();
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => resolve(Buffer.concat(chunks)));
        },
      );
      req.on("error", reject);
      req.once("close", () => reject(new Error("request closed")));
      req.once("upgrade", (_response, socket) => {
        socket.destroy();
        reject(new Error("unsupported response"));
      });
      req.end();
    });
  }
}
