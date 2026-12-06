import { expect, it } from "vitest";
import { transportReason } from "./attempt-diagnostics.ts";

it.each([
  ["ENOTFOUND", "dns"],
  ["ECONNREFUSED", "connection_refused"],
  ["UND_ERR_SOCKET", "connection_lost"],
  ["ERR_TLS_CERT_ALTNAME_INVALID", "tls"],
  ["ETIMEDOUT", "timeout"],
  ["sensitive arbitrary error code", "transport_unknown"],
])("classifies a wrapped %s without using its message", (code, expected) => {
  const cause = Object.assign(new Error("sensitive transport detail"), {
    code,
  });
  expect(transportReason(new TypeError("fetch failed", { cause }))).toBe(
    expected,
  );
});

it("recognizes the fetch deadline and bounds unknown cause chains", () => {
  expect(transportReason(new DOMException("private", "TimeoutError"))).toBe(
    "timeout",
  );
  const cycle = new Error("private");
  cycle.cause = cycle;
  expect(transportReason(cycle)).toBe("transport_unknown");
});
