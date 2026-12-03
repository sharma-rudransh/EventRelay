import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

type State = { overdue: boolean; unavailable: boolean };

export async function monitorAlerts(directory: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, "alerts.json");
  let state: State = { overdue: false, unavailable: false };
  try {
    const saved = JSON.parse(await readFile(file, "utf8"));
    if (
      typeof saved?.overdue !== "boolean" ||
      typeof saved.unavailable !== "boolean"
    )
      throw Error("Invalid queue monitor alert state");
    state = saved;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  async function save(next: State) {
    if (
      next.overdue === state.overdue &&
      next.unavailable === state.unavailable
    )
      return;
    await writeFile(file + ".tmp", JSON.stringify(next), { mode: 0o600 });
    await rename(file + ".tmp", file);
    state = next;
  }
  let first = true;
  // undefined means sampling failed; null is a successful, empty queue.
  return async (age: number | null | undefined) => {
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
    await save({ overdue, unavailable });
    first = false;
    return !unavailable && !overdue;
  };
}
