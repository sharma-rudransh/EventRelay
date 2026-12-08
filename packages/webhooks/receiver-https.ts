import https from "node:https";
import type { IncomingMessage } from "node:http";
import type { signedHeaders } from "./signatures.ts";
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

export function receiverHosts() {
  return new Set(
    (process.env.EVENTRELAY_RECEIVER_HOSTS ?? "")
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  );
}
export class ReceiverPolicyDenied extends Error {}
export class ReceiverAddressDenied extends ReceiverPolicyDenied {}
// A pre-upgrade verification allowlist authorized credential-free GETs only.
export function deliveryHosts() {
  const approved = receiverHosts();
  return new Set(
    (process.env.EVENTRELAY_DELIVERY_HOSTS ?? "")
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter((h) => approved.has(h)),
  );
}
type Headers = ReturnType<typeof signedHeaders>;
type Post = {
  body: Buffer;
  purpose: "activation" | "delivery";
  // Call start synchronously while signing authority is still held. The
  // authorization promise releases its locks without waiting for the peer.
  authorize: (
    start: (headers: Headers, leaseDeadline?: number) => void,
  ) => Promise<void>;
};

async function pinnedRequest<T>(
  input: string,
  hosts: ReadonlySet<string>,
  post: Post | null,
  consume: (
    res: IncomingMessage,
    resolve: (result: T) => void,
    reject: (e: Error) => void,
  ) => void,
): Promise<T> {
  const url = receiverURL(input, hosts);
  if (!url) throw new ReceiverPolicyDenied();
  const resolver = new Resolver({ timeout: 1500, tries: 1 });
  const controller = new AbortController();
  const deadline = Promise.withResolvers<never>();
  const budget = post?.purpose === "delivery" ? 5000 : 4000;
  const until = performance.now() + budget;
  const timer = setTimeout(() => {
    // Cancellation cleans up the transport; it need not deliver another event.
    deadline.reject(new Error("receiver deadline"));
    controller.abort();
    resolver.cancel();
  }, budget);
  try {
    return await Promise.race([deadline.promise, read(url)]);
  } catch (error) {
    // Authorization can fail to commit after start() has created the socket.
    // End it before clearing the independent deadline.
    controller.abort();
    throw error;
  } finally {
    clearTimeout(timer);
  }

  async function read(target: URL): Promise<T> {
    const addresses = await resolver.resolve4(target.hostname + ".");
    controller.signal.throwIfAborted();
    if (
      !addresses.length ||
      addresses.some((ip) => !isIPv4(ip) || excluded.check(ip, "ipv4"))
    )
      throw new ReceiverAddressDenied();
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const start = (signature: Headers | null, leaseDeadline = Infinity) => {
      controller.signal.throwIfAborted();
      if (performance.now() >= Math.min(until, leaseDeadline))
        throw new Error("dispatch deadline");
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
          method: post ? "POST" : "GET",
          headers: post
            ? {
                Host: target.hostname,
                "Content-Type": "application/json",
                "Content-Length": post.body.length,
                ...signature,
              }
            : { Host: target.hostname, Accept: "text/plain" },
          maxHeaderSize: 8192,
          signal: controller.signal,
        },
        (res) => {
          res.on("error", reject);
          res.once("close", () => reject(new Error("response closed")));
          consume(res, resolve, reject);
        },
      );
      req.on("error", reject);
      req.once("close", () => reject(new Error("request closed")));
      req.once("upgrade", (_response, socket) => {
        socket.destroy();
        reject(new Error("unsupported response"));
      });
      req.end(post?.body);
    };
    const [, result] = await Promise.all([
      post ? post.authorize(start) : start(null),
      promise,
    ]);
    return result;
  }
}

export function readReceiverProof(
  input: string,
  hosts: ReadonlySet<string>,
): Promise<Buffer> {
  return pinnedRequest<Buffer>(input, hosts, null, (res, resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    const refuse = () => {
      reject(new Error("unusable response"));
      res.destroy();
    };
    if (
      res.statusCode !== 200 ||
      res.headers["content-encoding"] ||
      Number(res.headers["content-length"]) > 128
    )
      return refuse();
    res.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 128) return refuse();
      chunks.push(chunk);
    });
    res.on("end", () => resolve(Buffer.concat(chunks)));
  }).catch(() => {
    throw new Error("receiver unavailable");
  });
}

export function postReceiver(
  input: string,
  hosts: ReadonlySet<string>,
  body: Buffer,
  purpose: Post["purpose"],
  authorize: Post["authorize"],
) {
  if (body.length > 256 * 1024) throw new ReceiverPolicyDenied();
  return pinnedRequest<{ status: number; retryAfter: string | null }>(
    input,
    hosts,
    { body, purpose, authorize },
    (res, resolve, reject) => {
      if (!res.statusCode) reject(new Error("missing HTTP status"));
      else
        resolve({
          status: res.statusCode,
          retryAfter: res.headers["retry-after"] ?? null,
        });
      res.destroy(); // Only bounded headers matter; never collect or log receiver bodies.
    },
  );
}
