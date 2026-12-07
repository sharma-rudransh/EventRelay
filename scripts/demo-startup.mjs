import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

export const projectPattern =
  /^eventrelay-demo-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const composeArgs = (project) => [
  "compose",
  "-f",
  "compose.yaml",
  "-p",
  project,
  "--profile",
  "app",
];
const directory = join("tmp", "quickstart");
export function stateFile(project) {
  if (!projectPattern.test(project)) throw Error("Invalid demo project");
  return join(directory, `${project}.sqlite`);
}
export function registerRun(project, daemon, context) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(stateFile(project));
  try {
    db.exec(
      "CREATE TABLE run (daemon TEXT NOT NULL, context TEXT, sealed INTEGER NOT NULL)",
    );
    db.prepare("INSERT INTO run VALUES (?, ?, 0)").run(daemon, context);
  } finally {
    db.close();
  }
}
// The detached launcher, not the terminal process, holds the write lock for
// the full lifetime of each mutating Compose command. Recovery's UPDATE must
// wait for that command; once committed it also fences out late launchers.
// mode=rw fails closed if cleanup has already removed the run record.
const openRun = (project) =>
  new DatabaseSync(pathToFileURL(stateFile(project)).href + "?mode=rw", {
    timeout: 180000,
  });
export function runContext(project, daemon) {
  const db = openRun(project);
  try {
    const run = db
      .prepare("SELECT context FROM run WHERE daemon=?")
      .get(daemon);
    if (!run) throw Error("Recovery daemon does not match the recorded run.");
    return run.context;
  } finally {
    db.close();
  }
}
export function sealStartup(project) {
  const db = openRun(project);
  try {
    db.exec("UPDATE run SET sealed=1");
  } finally {
    db.close();
  }
}
if (import.meta.main) {
  const [project, stage] = process.argv.slice(2);
  const args =
    stage === "build"
      ? ["build", "migrate"]
      : stage === "up"
        ? ["up", "--wait", "--wait-timeout", "120", "api", "worker"]
        : null;
  if (!args) throw Error("Invalid startup phase");
  const db = openRun(project);
  try {
    db.exec("BEGIN IMMEDIATE");
    if (db.prepare("SELECT sealed FROM run").get()?.sealed !== 0)
      throw Error("Demo recovery has already started");
    execFileSync("docker", [...composeArgs(project), ...args], {
      stdio: "inherit",
    });
  } finally {
    db.close();
  }
}
