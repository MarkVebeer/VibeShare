import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { networkInterfaces } from "node:os";
import { generate } from "selfsigned";
import { config } from "./config";

export function lanIPv4s(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) if (a.family === "IPv4" && !a.internal) out.push(a.address);
  }
  return out;
}

/** Returns the cert + key PEM paths; generates a self-signed pair (with the LAN IPs in the SAN) if missing. */
export async function ensureCerts(): Promise<{ cert: string; key: string }> {
  if (config.tlsCert && config.tlsKey) return { cert: config.tlsCert, key: config.tlsKey };

  const dir = join(import.meta.dir, "..", "certs");
  const cert = join(dir, "cert.pem");
  const key = join(dir, "key.pem");
  if (existsSync(cert) && existsSync(key)) return { cert, key };

  mkdirSync(dir, { recursive: true });
  const ips = ["127.0.0.1", ...lanIPv4s()];
  const now = new Date();
  const pems = await generate([{ name: "commonName", value: "vibeshare.local" }], {
    keyType: "ec",
    curve: "P-256",
    algorithm: "sha256",
    notBeforeDate: new Date(now.getTime() - 86400_000),
    notAfterDate: new Date(now.getTime() + 10 * 365 * 86400_000),
    extensions: [
      { name: "basicConstraints", cA: false },
      { name: "keyUsage", digitalSignature: true, keyEncipherment: true },
      { name: "extKeyUsage", serverAuth: true },
      {
        name: "subjectAltName",
        altNames: [
          { type: 2, value: "localhost" },
          { type: 2, value: "vibeshare.local" },
          ...ips.map((ip) => ({ type: 7 as const, ip })),
        ],
      },
    ],
  });
  writeFileSync(cert, pems.cert);
  writeFileSync(key, pems.private);
  console.log(`[tls] generated a self-signed certificate in ${dir}`);
  return { cert, key };
}
