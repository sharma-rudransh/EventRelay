import http from "k6/http";
import { sleep } from "k6";
import { Counter, Trend } from "k6/metrics";
import execution from "k6/execution";

// The local runner prepends the ephemeral tenant tokens and event count via stdin.
const accepted = new Counter("events_accepted");
const backpressure = new Counter("responses_429");
const latency = new Trend("event_publish_ms", true);
export const options = {
  scenarios: {
    publish: {
      executor: "per-vu-iterations",
      vus: 3,
      iterations: 1,
      maxDuration: "65m",
    },
  },
  summaryTrendStats: ["med", "p(95)", "p(99)"],
};

export default function () {
  const lane = __VU - 1;
  for (let sequence = lane; sequence < eventCount; sequence += 3) {
    const start = Date.now();
    const body = JSON.stringify({
      type: "benchmark.delivery",
      data: { sequence },
    });
    for (let attempt = 1; attempt <= 6; attempt++) {
      const res = http.post("http://api:3000/v1/events", body, {
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + publishTokens[lane],
          "Idempotency-Key": "bench-" + sequence,
        },
        timeout: "10s",
        redirects: 0,
      });
      if (res.status === 202 && typeof res.json("id") === "string") {
        accepted.add(1);
        latency.add(Date.now() - start);
        break;
      }
      const wait = Number(res.headers["Retry-After"]);
      if (
        res.status !== 429 ||
        wait < 1 ||
        wait > 60 ||
        !Number.isFinite(wait) ||
        attempt === 6
      ) {
        execution.test.abort(
          "Unexpected publish response or retry limit: HTTP " + res.status,
        );
        return;
      }
      backpressure.add(1);
      sleep(wait);
    }
  }
}

export function handleSummary(data) {
  const samples = data.metrics.event_publish_ms?.values;
  return {
    stdout: JSON.stringify({
      accepted: data.metrics.events_accepted?.values.count ?? 0,
      http429: data.metrics.responses_429?.values.count ?? 0,
      publishMs: samples && {
        p50: samples.med,
        p95: samples["p(95)"],
        p99: samples["p(99)"],
      },
      publishSeconds: data.state.testRunDurationMs / 1000,
    }),
  };
}
