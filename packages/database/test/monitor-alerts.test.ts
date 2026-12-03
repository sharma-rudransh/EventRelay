import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { monitorAlerts } from "../src/monitor-alerts.ts";
import { sampleHealthyUntil } from "../src/monitor-health.ts";

it("expires a healthy sample from observation time even when reporting stalls", async () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(1000);
  try {
    const until = await sampleHealthyUntil(
      async () => ({ oldestDueAgeMs: null }),
      async () => {
        clock.mockReturnValue(36000);
        return true;
      },
    );
    expect(until).toBe(31000);
    expect(performance.now()).toBeGreaterThan(until);
    expect(
      await sampleHealthyUntil(
        async () => ({ oldestDueAgeMs: null }),
        async () => true,
      ),
    ).toBe(66000);
  } finally {
    clock.mockRestore();
  }
});

it.each(['{"truncated"', '{"overdue":1,"unavailable":false}'])(
  "preserves invalid state and resumes from a real sample: %s",
  async (invalid) => {
    const dir = await mkdtemp(join(tmpdir(), "eventrelay-monitor-"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      await writeFile(join(dir, "alerts.json"), invalid);
      const sample = monitorAlerts(dir);
      expect(await sample(null)).toBe(true);
      const backup = (await readdir(dir)).find((f) =>
        f.startsWith("alerts.invalid-"),
      );
      expect(await readFile(join(dir, backup!), "utf8")).toBe(invalid);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("Earlier recoveries are unknown"),
      );
      expect(info).not.toHaveBeenCalled();
      expect(await sample(31000)).toBe(false);
      expect(await monitorAlerts(dir)(null)).toBe(true);
      expect(info).toHaveBeenCalledWith("CLEARED queue overdue");
    } finally {
      vi.restoreAllMocks();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it("reports current samples during a storage failure and reconciles when storage returns", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eventrelay-monitor-"));
  const path = join(dir, "alerts.json");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  try {
    // A directory at the state-file path gives a portable read failure, even as root.
    await mkdir(path);
    const sample = monitorAlerts(dir);
    expect(await sample(null)).toBe(false);
    expect(await sample(37000)).toBe(false);
    expect(warn.mock.calls).toEqual([
      ["ALERT queue monitor state storage unavailable"],
      ["ALERT queue overdue: oldest due age 37000 ms"],
    ]);
    await rm(path, { recursive: true });
    await writeFile(
      path,
      JSON.stringify({ overdue: false, unavailable: true }),
    );
    expect(await sample(null)).toBe(true);
    expect(info.mock.calls).toEqual([
      ["Queue monitoring restored"],
      ["CLEARED queue overdue"],
      ["Queue monitor state storage restored"],
    ]);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      overdue: false,
      unavailable: false,
    });
  } finally {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});

it("retries failed writes without reporting an old recovery on every poll", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eventrelay-monitor-"));
  const path = join(dir, "alerts.json");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  try {
    const previous = { overdue: true, unavailable: false };
    await writeFile(path, JSON.stringify(previous));
    await mkdir(path + ".tmp");
    const sample = monitorAlerts(dir);
    expect(await sample(null)).toBe(false);
    expect(await sample(null)).toBe(false);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(previous);
    expect(warn.mock.calls).toEqual([
      ["ALERT queue monitor state storage unavailable"],
    ]);
    expect(info.mock.calls).toEqual([["CLEARED queue overdue"]]);
    await rm(path + ".tmp", { recursive: true });
    expect(await sample(null)).toBe(true);
    expect(info.mock.calls.at(-1)).toEqual([
      "Queue monitor state storage restored",
    ]);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      overdue: false,
      unavailable: false,
    });
  } finally {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});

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
