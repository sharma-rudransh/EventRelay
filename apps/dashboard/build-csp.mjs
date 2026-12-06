import { createHash } from "node:crypto";
import { globSync, readFileSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "parse5";

// Hash the parsed text from this build only. Next emits different inline
// hydration scripts for each exported page, including its static error pages.
const out = fileURLToPath(new URL("./out/", import.meta.url));
const hash = (text) => createHash("sha256").update(text).digest("base64");
const pages = {};
for (const file of globSync("**/*.html", { cwd: out })) {
  const scripts = new Set(),
    styles = new Set(),
    attributes = new Set();
  function visit(node) {
    if (node.tagName === "script" || node.tagName === "style") {
      const text = node.childNodes.map((child) => child.value).join("");
      if (text && !node.attrs.some((attr) => attr.name === "src"))
        (node.tagName === "script" ? scripts : styles).add(hash(text));
    }
    const style = node.attrs?.find((attr) => attr.name === "style");
    if (style) attributes.add(hash(style.value));
    node.childNodes?.forEach(visit);
  }
  visit(parse(readFileSync(join(out, file), "utf8")));
  pages[file.split(sep).join("/")] = {
    scripts: [...scripts],
    styles: [...styles],
    attributes: [...attributes],
  };
}
if (!pages["index.html"])
  throw new Error("Dashboard export is missing index.html");
writeFileSync(join(out, ".csp-hashes.json"), JSON.stringify(pages));
