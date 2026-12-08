import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { localTLS } from "../../../tests/fixtures/https-receiver.ts";
import {
  readReceiverProof,
  receiverURL,
  postReceiver,
} from "../../../packages/webhooks/receiver-https.ts";
import { signedHeaders } from "../../../packages/webhooks/signatures.ts";
import { randomBytes, randomUUID } from "node:crypto";

let fixture: Awaited<ReturnType<typeof localTLS>>;
const hosts = new Set(["receiver.example.test", "wrong.example.test"]);
const base = "https://receiver.example.test";
const visits: string[] = [];
beforeAll(async () => {
  fixture = await localTLS((req, res) => {
    visits.push(req.url!);
    switch (req.url) {
      case "/redirect":
        res.writeHead(302, { Location: base + "/proof" }).end();
        break;
      case "/oversized":
        res.writeHead(200);
        res.write("a".repeat(100));
        res.end("a".repeat(100));
        break;
      case "/stall":
        res.write("a");
        break;
      default:
        res.end(`${req.method} ${req.headers.host} ${req.url}`);
    }
  });
});
afterAll(async () => {
  await fixture?.close();
});
it("accepts only explicitly allowed HTTPS DNS hosts, standard port and plain paths", () => {
  expect(receiverURL(base + ":443/proof", hosts)?.href).toBe(base + "/proof");
  for (const url of [
    base + "?q=x",
    base + "/a#frag",
    base + ":8080/path",
    base + "/../proof",
    base + "/%20",
    "http://receiver.example.test",
    "https://other.example.test",
    "https://x@receiver.example.test",
    "https://127.0.0.1",
    "https://[::1]",
    base + "\\path",
  ])
    expect(receiverURL(url, hosts)).toBeNull();
});
it("checks all A answers on every probe and dials only the approved literal with the original TLS identity", async () => {
  expect((await readReceiverProof(base + "/proof", hosts)).toString()).toBe(
    "GET receiver.example.test /proof",
  );
  expect(fixture.dns).toHaveBeenLastCalledWith("receiver.example.test.");
  const attempts = fixture.dial.mock.calls.length;
  for (const blocked of [
    "10.1.2.3",
    "127.0.0.1",
    "169.254.1.2",
    "100.64.0.1",
    "192.168.0.1",
    "168.63.129.16",
    "224.0.0.1",
    "::1",
  ]) {
    fixture.dns.mockResolvedValueOnce([fixture.address, blocked]);
    await expect(readReceiverProof(base + "/proof", hosts)).rejects.toThrow(
      "receiver unavailable",
    );
  }
  expect(fixture.dial.mock.calls).toHaveLength(attempts);
  await expect(
    readReceiverProof("https://wrong.example.test/proof", hosts),
  ).rejects.toThrow("receiver unavailable");
});
it("does not follow redirects or buffer oversized responses", async () => {
  const before = visits.length;
  await expect(readReceiverProof(base + "/redirect", hosts)).rejects.toThrow();
  expect(visits.slice(before)).toEqual(["/redirect"]);
  await expect(readReceiverProof(base + "/oversized", hosts)).rejects.toThrow();
});
it("ends a partially received response at the total deadline", async () => {
  await expect(readReceiverProof(base + "/stall", hosts)).rejects.toThrow(
    "receiver unavailable",
  );
}, 8000);

it("settles at the deadline even without a cancellation event, and never dials a late DNS answer", async () => {
  const late = Promise.withResolvers<string[]>();
  const attempts = fixture.dial.mock.calls.length;
  fixture.dns.mockImplementationOnce(() => late.promise);
  vi.useFakeTimers();
  try {
    const result = expect(
      readReceiverProof(base + "/proof", hosts),
    ).rejects.toThrow("receiver unavailable");
    await vi.advanceTimersByTimeAsync(4000);
    await result;
    late.resolve([fixture.address]);
    await Promise.resolve();
    expect(fixture.dial.mock.calls).toHaveLength(attempts);
  } finally {
    late.resolve([]);
    vi.useRealTimers();
  }
});

it("allows delivery after four seconds but never starts after its five-second budget or lease", async () => {
  const body = Buffer.from("{}"),
    headers = signedHeaders(randomBytes(32), randomUUID(), randomUUID(), body);
  for (const [elapsed, expiredLease, expected] of [
    [4500, false, true],
    [5001, false, false],
    [10, true, false],
  ] as const) {
    const dns = Promise.withResolvers<string[]>();
    fixture.dns.mockImplementationOnce(() => dns.promise);
    const before = fixture.dial.mock.calls.length;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const result = postReceiver(
        base + "/post",
        hosts,
        body,
        "delivery",
        async (start) =>
          start(headers, expiredLease ? performance.now() - 1 : Infinity),
      ).then(
        (r) => r.status === 200,
        () => false,
      );
      await vi.advanceTimersByTimeAsync(elapsed);
      dns.resolve([fixture.address]);
      expect(await result).toBe(expected);
      expect(fixture.dial.mock.calls.length - before).toBe(expected ? 1 : 0);
    } finally {
      dns.resolve([]);
      vi.useRealTimers();
    }
  }
});
