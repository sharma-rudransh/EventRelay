import { readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { ServerResponse } from "node:http";

const restrictions =
  "default-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'";

export const browserHeaders = {
  "Content-Security-Policy": restrictions,
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

export function dashboardHeaders(root: string) {
  type Sources = { scripts: string[]; styles: string[]; attributes: string[] };
  const policies = new Map<string, string>();
  try {
    const pages: Record<string, Sources> = JSON.parse(
      readFileSync(join(root, ".csp-hashes.json"), "utf8"),
    );
    const hashes = (values: string[]) =>
      values
        .map((v) => {
          if (!/^[A-Za-z0-9+/]{43}=$/.test(v))
            throw new Error("Invalid dashboard CSP hash");
          return `'sha256-${v}'`;
        })
        .join(" ");
    for (const [page, { scripts, styles, attributes }] of Object.entries(
      pages,
    )) {
      policies.set(
        page,
        [
          restrictions,
          `script-src 'self' ${hashes(scripts)}`.trimEnd(),
          "script-src-attr 'none'",
          `style-src 'self' ${hashes(styles)}`.trimEnd(),
          `style-src-attr ${attributes.length ? "'unsafe-hashes' " + hashes(attributes) : "'none'"}`,
          "font-src 'self'",
          "img-src 'self' data:",
          "connect-src 'self'",
        ].join("; "),
      );
    }
  } catch (error) {
    // Running the native API without a dashboard build is supported. Never
    // relax script restrictions to compensate for a missing export manifest.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return (res: ServerResponse, file: string) => {
    const policy = policies.get(relative(root, file).split(sep).join("/"));
    if (policy) res.setHeader("Content-Security-Policy", policy);
  };
}
