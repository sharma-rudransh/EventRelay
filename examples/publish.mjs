import { readFile } from "node:fs/promises";

// Allocate and save the submission key before the first call. This function
// deliberately does not invent a new one when a response is lost.
export async function publishEvent(origin, token, key, event) {
  const url = new URL(origin);
  if (
    url.origin !== origin ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
    )
  )
    throw Error("Use a bare HTTPS origin or loopback HTTP origin");
  if (!token || !key)
    throw Error("Supply a publish token and a stable submission key");
  const response = await fetch(new URL("/v1/events", url), {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10000),
    headers: {
      Authorization: `Bearer ${token}`,
      "Idempotency-Key": key,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(event),
  });
  if (![200, 202].includes(response.status))
    throw Error(`Publish returned HTTP ${response.status}`);
  const { id } = await response.json();
  if (typeof id !== "string" || !id) throw Error("Missing confirmation ID");
  return { status: response.status, id };
}

if (import.meta.main) {
  const event = JSON.parse(
    await readFile(new URL("./order-created.json", import.meta.url), "utf8"),
  );
  const result = await publishEvent(
    process.env.EVENTRELAY_ORIGIN ?? "http://127.0.0.1:3000",
    process.env.EVENTRELAY_PUBLISH_KEY,
    process.argv[2],
    event,
  );
  console.log(`Publish HTTP ${result.status}; event ${result.id}`);
}
