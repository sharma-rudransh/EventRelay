import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

type State = { overdue: boolean; unavailable: boolean };

async function readState(file: string): Promise<State> {
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { overdue: false, unavailable: false };
    throw error;
  }
  try {
    const saved = JSON.parse(raw);
    if (
      typeof saved?.overdue !== "boolean" ||
      typeof saved.unavailable !== "boolean"
    )
      throw Error("Invalid alert flags");
    return { overdue: saved.overdue, unavailable: saved.unavailable };
  } catch {
    const backup = "alerts.invalid-" + randomUUID() + ".json";
    await rename(file, join(dirname(file), backup));
    console.warn(
      `Queue alert history unavailable; preserved ${backup}. Earlier recoveries are unknown.`,
    );
    return { overdue: false, unavailable: false };
  }
}

export function monitorAlerts(directory: string) {
  const file = join(directory, "alerts.json");
  let state: State = { overdue: false, unavailable: false };
  let disk: State | undefined;
  let storageFailed = false;
  function storageFailure() {
    if (!storageFailed)
      console.warn("ALERT queue monitor state storage unavailable");
    storageFailed = true;
  }
  async function save(next: State) {
    if (!disk) return false;
    if (
      next.overdue === disk.overdue &&
      next.unavailable === disk.unavailable &&
      !storageFailed
    )
      return true;
    try {
      await writeFile(file + ".tmp", JSON.stringify(next), { mode: 0o600 });
      await rename(file + ".tmp", file);
      disk = next;
      return true;
    } catch {
      storageFailure();
      return false;
    }
  }
  let first = true;
  // undefined means sampling failed; null is a successful, empty queue.
  return async (age: number | null | undefined) => {
    if (!disk) {
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        disk = await readState(file);
        state = {
          overdue: state.overdue || disk.overdue,
          unavailable: state.unavailable || disk.unavailable,
        };
      } catch {
        storageFailure();
      }
    }
    const previous = state;
    const unavailable = age === undefined;
    const overdue = unavailable
      ? previous.overdue
      : age !== null && age >= 30000;
    // Remember opens before reporting them; forget closes only after reporting.
    // A crash can repeat a transition. A restart reasserts an active alert.
    await save({
      overdue: previous.overdue || overdue,
      unavailable: previous.unavailable || unavailable,
    });
    if (unavailable && (first || !previous.unavailable))
      console.warn("ALERT queue monitoring unavailable");
    if (!unavailable && previous.unavailable)
      console.info("Queue monitoring restored");
    if (
      !unavailable &&
      overdue &&
      (first || !previous.overdue || previous.unavailable)
    )
      console.warn(`ALERT queue overdue: oldest due age ${age} ms`);
    if (!overdue && previous.overdue) console.info("CLEARED queue overdue");
    const saved = await save({ overdue, unavailable });
    state = { overdue, unavailable };
    if (saved && storageFailed) {
      console.info("Queue monitor state storage restored");
      storageFailed = false;
    }
    first = false;
    return saved && !unavailable && !overdue;
  };
}
