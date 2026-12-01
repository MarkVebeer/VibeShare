import crypto from "node:crypto";

export const SHA_PATTERN = /^[0-9a-f]{40}$/;

// GitHub signs the raw request body with HMAC-SHA256 and sends `sha256=<hex>`.
export function verifySignature(secret, rawBody, header) {
  if (!secret || typeof header !== "string" || !header.startsWith("sha256=")) return false;
  const expected = Buffer.from(`sha256=${crypto.createHmac("sha256", secret).update(rawBody).digest("hex")}`);
  const received = Buffer.from(header);
  return expected.length === received.length && crypto.timingSafeEqual(expected, received);
}

// Returns the pushed commit when the webhook is a push to the deploy branch, otherwise null.
export function pushedCommit(event, payload, branch) {
  if (event !== "push" || !payload || payload.ref !== `refs/heads/${branch}` || payload.deleted) return null;
  return SHA_PATTERN.test(payload.after || "") ? payload.after : null;
}

// Release folders to delete: everything but the newest `keep` by mtime, and never the protected ones.
export function releasesToPrune(releases, protectedShas, keep = 3) {
  const candidates = releases.filter((r) => SHA_PATTERN.test(r.name)).sort((a, b) => b.mtimeMs - a.mtimeMs);
  const kept = new Set(protectedShas.filter(Boolean));
  for (const r of candidates) {
    if (kept.size >= keep) break;
    kept.add(r.name);
  }
  return candidates.filter((r) => !kept.has(r.name)).map((r) => r.name);
}

// { owner, name } for a GitHub remote in https or ssh form, otherwise null.
export function parseGithubRepo(remote) {
  const m = String(remote || "").trim().match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  return m ? { owner: m[1], name: m[2] } : null;
}

// GitHub rejects commit status descriptions longer than 140 characters.
export function statusText(text) {
  const v = String(text || "").trim();
  return v.length > 140 ? `${v.slice(0, 139)}…` : v;
}

const STEP_FAILURES = { install: "Install failed", test: "Tests failed", health: "Health check failed" };

// A short reason for GitHub from the supervisor's error messages, such as "test failed (exit 1)".
export function failureSummary(error) {
  const message = String(error?.message || error || "");
  if (message.startsWith("health check failed")) return STEP_FAILURES.health;
  const step = message.match(/^(\w+) failed/)?.[1];
  return STEP_FAILURES[step] || "Deploy failed";
}
