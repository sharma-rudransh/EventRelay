import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { monitorAlerts } from "../src/monitor-alerts.ts";

it("keeps an overdue alert open across an unreadable queue and independent monitor restarts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eventrelay-monitor-"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  try {
    const original = await monitorAlerts(dir);
    expect(await original(null)).toBe(true);
    expect(info).not.toHaveBeenCalled();
    expect(await original(30000)).toBe(false);

    const duringOutage = await monitorAlerts(dir);
    expect(await duringOutage(undefined)).toBe(false);
    expect(await duringOutage(undefined)).toBe(false);
    expect(info).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([
      ["ALERT queue overdue: oldest due age 30000 ms"],
      ["ALERT queue monitoring unavailable"],
    ]);

    const resumed = await monitorAlerts(dir);
    expect(await resumed(42000)).toBe(false);
    expect(info.mock.calls).toEqual([["Queue monitoring restored"]]);
    expect(await resumed(null)).toBe(true);
    expect(await (await monitorAlerts(dir))(null)).toBe(true);
    expect(info.mock.calls).toEqual([
      ["Queue monitoring restored"],
      ["CLEARED queue overdue"],
    ]);
  } finally {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});
