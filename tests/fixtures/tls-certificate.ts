import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Disposable test identity; nothing is installed in the machine trust store.
export async function fixtureCertificate(...hosts: string[]) {
  const gitOpenSSL = join(
    process.env.ProgramFiles ?? "C:\\Program Files",
    "Git",
    "usr",
    "bin",
    "openssl.exe",
  );
  const dir = await mkdtemp(join(tmpdir(), "relay-tls-"));
  try {
    execFileSync(
      process.platform === "win32" && existsSync(gitOpenSSL)
        ? gitOpenSSL
        : "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        `/CN=${hosts[0]}`,
        "-addext",
        `subjectAltName=${hosts.map((host) => "DNS:" + host).join(",")}`,
        "-keyout",
        "key.pem",
        "-out",
        "cert.pem",
      ],
      { cwd: dir, stdio: "ignore" },
    );
    const [key, cert] = await Promise.all(
      ["key.pem", "cert.pem"].map((file) => readFile(join(dir, file))),
    );
    return { key, cert };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
