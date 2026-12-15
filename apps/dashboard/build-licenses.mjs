import { copyFileSync, readFileSync, writeFileSync } from "node:fs";

const root = new URL("../../", import.meta.url);
const output = new URL("./out/licenses/", import.meta.url);
copyFileSync(new URL("LICENSE", root), new URL("eventrelay.txt", output));

function notice(file) {
  const text = readFileSync(file, "utf8").trim();
  if (!/copyright/i.test(text) || !/permission|Apache License/i.test(text))
    throw Error(`Invalid notice: ${file}`);
  return text;
}

// The prebuilt polyfills have no separate license files in the Next package.
const polyfills = notice(new URL("./next-polyfills.txt", import.meta.url));

// Reviewed against webpack's production client chunks, including concatenated
// modules. Recheck this inventory when changing dependencies or browser imports.
// Next copies the IBM Plex notices from public/licenses during export.
const notices = [];
for (const [name, file = "LICENSE"] of [
  ["@reduxjs/toolkit"],
  ["@swc/helpers"],
  ["d3-array"],
  ["d3-color"],
  ["d3-format"],
  ["d3-interpolate"],
  ["d3-path"],
  ["d3-scale"],
  ["d3-shape"],
  ["d3-time"],
  ["d3-time-format"],
  ["decimal.js-light", "LICENCE.md"],
  ["es-toolkit"],
  ["eventemitter3"],
  ["immer"],
  ["lucide-react"],
  ["next", "license.md"],
  ["react"],
  ["react-dom"],
  ["react-is"],
  ["react-redux", "LICENSE.md"],
  ["recharts"],
  ["redux", "LICENSE.md"],
  ["redux-thunk", "LICENSE.md"],
  ["reselect"],
  ["scheduler"],
  ["tailwindcss"],
  ["tiny-invariant"],
  ["use-sync-external-store"],
  ["victory-vendor", "LICENSE.txt"],
]) {
  const dir = new URL(`node_modules/${name}/`, root);
  const { version } = JSON.parse(
    readFileSync(new URL("package.json", dir), "utf8"),
  );
  if (
    name === "next" &&
    polyfills.split(/\r?\n/, 1)[0] !==
      `Browser polyfills bundled with Next.js ${version}`
  )
    throw Error("Review next-polyfills.txt for the installed Next.js version");
  notices.push(`${name} ${version}\n\n${notice(new URL(file, dir))}`);
  if (name === "es-toolkit") notices.push(notice(new URL("NOTICE", dir)));
}

// These copies ship inside Next, separately from the workspace packages.
for (const name of [
  "path-to-regexp",
  "process",
  "react",
  "react-dom",
  "react-server-dom-webpack",
  "scheduler",
  "webpack",
]) {
  const file = new URL(`node_modules/next/dist/compiled/${name}/LICENSE`, root);
  notices.push(`${name} (bundled with Next.js)\n\n${notice(file)}`);
}

notices.push(polyfills);
writeFileSync(new URL("dashboard.txt", output), notices.join("\n\n") + "\n");
