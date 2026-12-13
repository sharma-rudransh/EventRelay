import http from "k6/http";
import { sleep } from "k6";
import execution from "k6/execution";
import { Counter, Trend } from "k6/metrics";

// The runner supplies only disposable credentials via stdin. Each VU owns
// one session or one publish lane for the entire run, including warm-up.
const { readers, publishers, rate, seconds, warmup } = fixture;
const origin = "http://api:3000/v1";
const reads = new Counter("dashboard_reads");
const completed = new Counter("completed_lanes");
const accepted = new Counter("accepted_events");
const throttled = new Counter("publish_throttled");
const dashboard = new Trend("dashboard_ms", true);
const publish = new Trend("publish_ms", true);
const lag = new Trend("publish_schedule_lag_ms", true);
const sizes = new Trend("publish_bytes");
export const options = {
  scenarios: {
    mixed: {
      executor: "per-vu-iterations",
      vus: readers.length + publishers.length,
      iterations: 1,
      maxDuration: `${warmup + seconds + 10}s`,
    },
  },
  summaryTrendStats: ["min", "med", "p(95)", "p(99)", "max"],
};

function waitUntil(time) {
  const ms = time - Date.now();
  if (ms > 0) sleep(ms / 1000);
}

function poll(reader, start, end) {
  let samples = 0;
  let sawDelivery = false;
  while (Date.now() < end) {
    const before = Date.now();
    const response = http.get(
      `${origin}/organizations/${reader.org}/dashboard`,
      {
        headers: { Cookie: reader.cookie },
        redirects: 0,
        timeout: "5s",
      },
    );
    const elapsed = Date.now() - before;
    if (response.status !== 200)
      execution.test.abort("Dashboard HTTP " + response.status);
    const body = response.json();
    if (
      body.viewerId !== reader.user ||
      body.viewerRole !== "owner" ||
      body.events.length !== 24 ||
      body.events.some((event) => event.type !== reader.type) ||
      body.detail?.type !== reader.type ||
      body.detail.id !== body.events[0].id ||
      "data" in body.detail ||
      body.endpoints.length !== 1 ||
      body.endpoints[0].id !== reader.endpoint ||
      body.detail.deliveries.some((d) => d.endpoint !== reader.endpoint)
    )
      execution.test.abort("Unexpected dashboard identity or contents");
    if (before >= start) {
      if (body.detail.deliveries.length) sawDelivery = true;
      dashboard.add(elapsed);
      reads.add(1);
      samples++;
    }
    // Mirror the visible workspace's delay after each completed response.
    let wait = 2000;
    for (const d of body.detail.deliveries) {
      if (d.state === "processing" || d.state === "pending") wait = 250;
      if (d.state === "retry_wait")
        wait = Math.min(wait, Math.max(250, d.retryInMs ?? 0));
    }
    waitUntil(Math.min(end, Date.now() + wait));
  }
  if (!samples) execution.test.abort("Dashboard had no measured reads");
  // Seeded events have no deliveries. A cached pre-load snapshot must not
  // satisfy the mixed workload, even if its viewer and event type match.
  if (publishers.some((p) => p.org === reader.org) && !sawDelivery)
    execution.test.abort("Dashboard did not observe any new delivery");
}

function send(lane, start) {
  const { type, token } = publishers[lane];
  const ids = [];
  for (let i = lane; i < seconds * rate; i += publishers.length) {
    const due = start + (1000 * i) / rate;
    const body = JSON.stringify({ type, data: { sequence: i } });
    sizes.add(body.length); // The fixture uses only ASCII.
    waitUntil(due);
    const before = Date.now();
    // Fail a missed slot rather than hiding an overloaded publisher by
    // extending the test or releasing a burst of catch-up requests.
    if (before - due >= 1000 / rate)
      execution.test.abort("Missed scheduled publish slot");
    lag.add(before - due);
    const response = http.post(`${origin}/events`, body, {
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + token,
        "Idempotency-Key": "capacity-" + i,
      },
      redirects: 0,
      timeout: "5s",
    });
    const elapsed = Date.now() - before;
    if (response.status === 429) {
      throttled.add(1);
      continue;
    }
    if (response.status !== 202)
      execution.test.abort("Publish HTTP " + response.status);
    const id = response.json("id");
    if (typeof id !== "string") execution.test.abort("Missing event ID");
    ids.push([i, id]);
    accepted.add(1);
    publish.add(elapsed);
  }
  // One small ledger per lane to the runner, never headers or bodies.
  console.log("accepted:" + JSON.stringify(ids));
}

export default function () {
  const start = execution.scenario.startTime + warmup * 1000;
  const index = __VU - 1;
  if (index < readers.length)
    poll(readers[index], start, start + seconds * 1000);
  else send(index - readers.length, start);
  // k6 counts an iteration even when JavaScript throws inside it.
  completed.add(1);
}

export function handleSummary(data) {
  const count = (name) => data.metrics[name]?.values.count ?? 0;
  function stats(name) {
    const s = data.metrics[name]?.values;
    return s && { p50: s.med, p95: s["p(95)"], p99: s["p(99)"], max: s.max };
  }
  return {
    stdout: JSON.stringify({
      completedLanes: count("completed_lanes"),
      reads: count("dashboard_reads"),
      accepted: count("accepted_events"),
      http429: count("publish_throttled"),
      dashboardMs: stats("dashboard_ms"),
      publishMs: stats("publish_ms"),
      publishBytes: data.metrics.publish_bytes && {
        min: data.metrics.publish_bytes.values.min,
        max: data.metrics.publish_bytes.values.max,
      },
      scheduleLagMs: stats("publish_schedule_lag_ms"),
      elapsedSeconds: data.state.testRunDurationMs / 1000,
    }),
  };
}
