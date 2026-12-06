import { expect, it } from "vitest";
import { labResult } from "./lab-result";
import type { Delivery } from "./client";

function attempt(
  number: number,
  http_status: number | null,
  outcome: string | null,
) {
  return { number, http_status, outcome, started_at: "" };
}
function delivery(state: string, ...attempts: Delivery["attempts"]): Delivery {
  return {
    id: "delivery",
    endpoint: "endpoint",
    state,
    count: attempts.length,
    attempts,
    replayed: false,
  };
}
const unavailable = attempt(1, 503, "failed");
const recovered = attempt(2, 200, "delivered");

it("distinguishes an observed automatic recovery from a pending, missing or replayed response", () => {
  expect(labResult("retry_once", delivery("pending"))).toMatch(/^Waiting/);
  expect(
    labResult(
      "retry_once",
      delivery("processing", attempt(2, null, null), unavailable),
    ),
  ).toMatch(/Waiting for the retry/);
  const complete = delivery("delivered", recovered, unavailable);
  expect(labResult("retry_once", complete)).toMatch(/^Matched/);
  expect(labResult("retry_once", { ...complete, replayed: true })).toMatch(
    /^Did not match/,
  );
  expect(
    labResult(
      "retry_once",
      delivery("delivered", recovered, attempt(1, null, "abandoned")),
    ),
  ).toMatch(/^Inconclusive/);
  expect(labResult("retry_once", delivery("dead_letter", unavailable))).toMatch(
    /^Did not match/,
  );
  expect(
    labResult(
      "retry_once",
      delivery("delivered", attempt(8, 200, "delivered")),
    ),
  ).toMatch(/missing from the visible history/);
});

it("requires a recorded 410 for the original rejection even if a different attempt later dead-letters", () => {
  const rejected = delivery("dead_letter", attempt(1, 410, "failed"));
  expect(labResult("reject", rejected)).toMatch(/^Matched/);
  expect(
    labResult("reject", { ...rejected, replayed: true, state: "pending" }),
  ).toMatch(/^Matched/);
  expect(
    labResult("reject", delivery("delivered", attempt(1, 200, "delivered"))),
  ).toMatch(/expected HTTP 410.*recorded HTTP 200/);
  expect(
    labResult(
      "reject",
      delivery(
        "dead_letter",
        attempt(2, 410, "failed"),
        attempt(1, null, "abandoned"),
      ),
    ),
  ).toMatch(/^Inconclusive/);
});
