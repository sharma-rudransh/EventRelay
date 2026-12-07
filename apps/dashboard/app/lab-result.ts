import type { Delivery, LabScenario } from "./client";

// Judge the original run. Attempt numbers survive replays; the inspector
// returns only the latest six and can receive rows in descending order.
export function labResult(scenario: LabScenario, d: Delivery): string {
  if (d.state === "canceled")
    return "Canceled: the endpoint was retired. No further attempts will be made.";
  const temporary = scenario === "retry_once";
  const expected = temporary ? 503 : 410;
  const first = d.attempts.find((a) => a.number === 1);
  if (!first && d.count > 0)
    return "Inconclusive: attempt 1 is missing from the visible history.";
  if (!first || first.outcome === null)
    return "Waiting for the first response.";
  if (first.http_status === null)
    return `Inconclusive: attempt 1 has no recorded HTTP response to confirm the expected ${expected}.`;
  if (first.http_status !== expected)
    return `Did not match: expected HTTP ${expected} on attempt 1, recorded HTTP ${first.http_status}.`;

  if (!temporary)
    return first.outcome === "failed" &&
      (d.state === "dead_letter" || d.replayed)
      ? "Matched: HTTP 410 sent the original delivery to dead letter."
      : "Inconclusive: HTTP 410 was recorded, but dead letter was not confirmed.";

  if (d.replayed)
    return "Did not match: the original delivery needed a manual replay.";
  const second = d.attempts.find((a) => a.number === 2);
  if (!second || second.outcome === null)
    return d.state === "dead_letter"
      ? "Did not match: the delivery reached dead letter before recovery."
      : "HTTP 503 recorded. Waiting for the retry response.";
  if (second.http_status === null)
    return "Inconclusive: attempt 2 has no recorded HTTP response.";
  if (second.http_status !== 200)
    return `Did not match: expected HTTP 200 on attempt 2, recorded HTTP ${second.http_status}.`;
  return first.outcome === "failed" &&
    second.outcome === "delivered" &&
    d.state === "delivered" &&
    d.count === 2
    ? "Matched: HTTP 503 on attempt 1, then HTTP 200 on the automatic retry."
    : "Inconclusive: the recorded responses do not confirm a completed retry.";
}
