import { copyFileSync, readFileSync, writeFileSync } from "node:fs";

const root = new URL("../../", import.meta.url);
const output = new URL("./out/licenses/", import.meta.url);
copyFileSync(new URL("LICENSE", root), new URL("eventrelay.txt", output));

// Use the full notices from the locked workspace install. In particular,
// Lucide includes a separate MIT notice for icons derived from Feather.
// Next already copies the two font licenses from public/licenses.
const notices = [];
for (const name of [
  "lucide-react",
  "next",
  "react",
  "react-dom",
  "recharts",
  "tailwindcss",
]) {
  const dir = new URL(`node_modules/${name}/`, root);
  const { version } = JSON.parse(
    readFileSync(new URL("package.json", dir), "utf8"),
  );
  const file = name === "next" ? "license.md" : "LICENSE";
  const text = readFileSync(new URL(file, dir), "utf8");
  notices.push(`${name} ${version}\n\n${text.trim()}`);
}
writeFileSync(new URL("dashboard.txt", output), notices.join("\n\n") + "\n");
