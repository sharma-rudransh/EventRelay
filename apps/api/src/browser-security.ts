import { readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { ServerResponse } from "node:http";
import type { Logger } from "pino";

const restrictions =
  "default-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'";

export const browserHeaders = {
  "Content-Security-Policy": restrictions,
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

export function dashboardHeaders(root: string, logger: Pick<Logger, "warn">) {
  type Sources = { scripts: string[]; styles: string[]; attributes: string[] };
  const policies = new Map<string, string>();
  try {
    const pages: Record<string, Sources> = JSON.parse(
      readFileSync(join(root, ".csp-hashes.json"), "utf8"),
    );
    if (!pages || !Object.hasOwn(pages, "index.html"))
      throw new Error("Missing dashboard index policy");
    const hashes = (values: string[]) => {
      if (!Array.isArray(values))
        throw new Error("Invalid dashboard CSP hash list");
      return values
        .map((v) => {
          if (typeof v !== "string" || !/^[A-Za-z0-9+/]{43}=$/.test(v))
            throw new Error("Invalid dashboard CSP hash");
          return `'sha256-${v}'`;
        })
        .join(" ");
    };
    for (const [page, { scripts, styles, attributes }] of Object.entries(
      pages,
    )) {
      const attributeHashes = hashes(attributes);
      policies.set(
        page,
        [
          restrictions,
          `script-src 'self' ${hashes(scripts)}`.trimEnd(),
          "script-src-attr 'none'",
          `style-src 'self' ${hashes(styles)}`.trimEnd(),
          `style-src-attr ${attributeHashes ? "'unsafe-hashes' " + attributeHashes : "'none'"}`,
          "font-src 'self'",
          "img-src 'self' data:",
          "connect-src 'self'",
        ].join("; "),
      );
    }
  } catch (error) {
    // A bad export must not enable even the pages parsed before the failure.
    policies.clear();
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      logger.warn({ event: "dashboard_csp_manifest_invalid" });
  }
  return (res: ServerResponse, file: string) => {
    const policy = policies.get(relative(root, file).split(sep).join("/"));
    if (policy) res.setHeader("Content-Security-Policy", policy);
  };
}
