import { describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import { failureSummary, parseGithubRepo, pushedCommit, releasesToPrune, statusText, verifySignature } from "./lib.js";

const sha = (c) => c.repeat(40);

describe("deploy lib", () => {
  test("webhook aláírás", () => {
    const body = '{"a":1}';
    const sig = "sha256=" + crypto.createHmac("sha256", "s3cret").update(body).digest("hex");
    expect(verifySignature("s3cret", body, sig)).toBe(true);
    expect(verifySignature("other", body, sig)).toBe(false);
    expect(verifySignature("s3cret", body, undefined)).toBe(false);
    expect(verifySignature("", body, sig)).toBe(false);
  });

  test("push commit csak a deploy branchre", () => {
    expect(pushedCommit("push", { ref: "refs/heads/main", after: sha("a") }, "main")).toBe(sha("a"));
    expect(pushedCommit("push", { ref: "refs/heads/dev", after: sha("a") }, "main")).toBe(null);
    expect(pushedCommit("push", { ref: "refs/heads/main", after: sha("a"), deleted: true }, "main")).toBe(null);
    expect(pushedCommit("ping", {}, "main")).toBe(null);
  });

  test("régi release-ek törlése", () => {
    const releases = ["a", "b", "c", "d", "e"].map((c, i) => ({ name: sha(c), mtimeMs: 100 - i }));
    expect(releasesToPrune(releases, [sha("e")], 3)).toEqual([sha("c"), sha("d")]);
    expect(releasesToPrune([{ name: "current", mtimeMs: 1 }], [], 3)).toEqual([]);
  });

  test("github remote felismerése", () => {
    expect(parseGithubRepo("https://github.com/MarkVebeer/VibeShare.git")).toEqual({ owner: "MarkVebeer", name: "VibeShare" });
    expect(parseGithubRepo("git@github.com:MarkVebeer/VibeShare.git")).toEqual({ owner: "MarkVebeer", name: "VibeShare" });
    expect(parseGithubRepo("https://gitlab.com/x/y")).toBe(null);
  });

  test("státusz szövegek", () => {
    expect(statusText("x".repeat(200)).length).toBe(140);
    expect(failureSummary(new Error("test failed (exit 1)"))).toBe("Tests failed");
    expect(failureSummary(new Error("health check failed: nope"))).toBe("Health check failed");
    expect(failureSummary(new Error("weird"))).toBe("Deploy failed");
  });
});
