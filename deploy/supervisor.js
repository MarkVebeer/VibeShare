// Automatic deploys for a single Pelican allocation (modelled on the F1-Calendar supervisor).
//
// A push to GIT_BRANCH (GitHub webhook, or polling as a fallback) -> the supervisor extracts the
// new commit into releases/<sha>, installs and tests it, starts it on an internal port and, once it
// is healthy, switches the public port over to it. On any failure the previous release keeps running.
//
// Unlike F1-Calendar there is NO HTTP proxy in front of the release (latency, and the WebSocket
// would have to be proxied too). The release opens the public port itself as soon as the previous
// one lets go of it. The switch is a few ms gap in signaling: browsers reconnect within ~100 ms,
// and P2P video keeps flowing the whole time.

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { failureSummary, parseGithubRepo, pushedCommit, releasesToPrune, SHA_PATTERN, verifySignature } from "./lib.js";
import { createReporter } from "./github.js";

const ROOT = path.resolve(import.meta.dir, "..");
const RELEASES_DIR = path.join(ROOT, "releases");
const CURRENT_FILE = path.join(RELEASES_DIR, "current");
const READY_MARKER = ".release-ready";
// The installer runs as root, so the checkout may belong to another user than this process.
const GIT = ["git", "-c", "safe.directory=*"];

const { env } = process;
const PORT = Number(env.SERVER_PORT || env.PORT || 8080);
const BRANCH = env.GIT_BRANCH || "main";
const SECRET = (env.DEPLOY_WEBHOOK_SECRET || "").trim();
const POLL_SECONDS = env.DEPLOY_POLL_SECONDS === undefined || env.DEPLOY_POLL_SECONDS === "" ? 120 : Number(env.DEPLOY_POLL_SECONDS);
const AUTO_DEPLOY = env.AUTO_DEPLOY !== "false";
const KEEP_RELEASES = 3;
const HEALTH_TIMEOUT_MS = 60_000;
const LISTEN_TIMEOUT_MS = 15_000;
const STOP_TIMEOUT_MS = 10_000;

const log = (...parts) => console.log("[deploy]", ...parts);
const logError = (...parts) => console.error("[deploy]", ...parts);
const short = (sha) => (sha ? sha.slice(0, 7) : "none");
const releaseDir = (sha) => path.join(RELEASES_DIR, sha);

let active = null; // { sha, internalPort, proc, healthy, exited, stopping, listening }
let controlUrl = "";
const supervisorInfo = { startedAt: new Date().toISOString(), startedFromCommit: null };
let reporter = createReporter({});
let shuttingDown = false;

// ---------- child processes ----------

async function pipeLines(stream, prefix, target) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = buffer.indexOf("\n")) >= 0) {
      target.write(`${prefix} ${buffer.slice(0, i).replace(/\r$/, "")}\n`);
      buffer = buffer.slice(i + 1);
    }
  }
  if (buffer) target.write(`${prefix} ${buffer}\n`);
}

// Runs a command to completion; throws `step failed (exit N)` on failure.
async function run(step, cmd, { cwd = ROOT, quiet = false, extraEnv = {} } = {}) {
  const proc = Bun.spawn(cmd, { cwd, env: { ...env, FORCE_COLOR: "0", ...extraEnv }, stdout: "pipe", stderr: "pipe" });
  const chunks = [];
  const collect = async (stream, target) => {
    if (!quiet) return pipeLines(stream, `[${step}]`, target);
    chunks.push(await new Response(stream).text());
  };
  await Promise.all([collect(proc.stdout, process.stdout), collect(proc.stderr, process.stderr), proc.exited]);
  if (proc.exitCode !== 0) {
    throw new Error(`${step} failed (exit ${proc.exitCode})${quiet ? `: ${chunks.join("").trim().slice(-500)}` : ""}`);
  }
}

async function output(cmd, cwd = ROOT) {
  const proc = Bun.spawn(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (proc.exitCode !== 0) throw new Error(`${cmd.join(" ")} failed: ${stderr.trim() || stdout.trim()}`);
  return stdout.trim();
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function startApp(sha) {
  const internalPort = await freePort();
  const app = { sha, internalPort, proc: null, healthy: false, exited: false, stopping: false };
  app.listening = new Promise((resolve) => (app.onListening = resolve));
  app.proc = Bun.spawn([process.execPath, "src/server.ts"], {
    cwd: releaseDir(sha),
    env: {
      ...env,
      PORT: String(PORT),
      SERVER_PORT: String(PORT),
      INTERNAL_PORT: String(internalPort),
      VIBESHARE_SUPERVISED: "1",
      DEPLOY_CONTROL_URL: controlUrl,
      BUILD_SHA: sha,
    },
    stdout: "pipe",
    stderr: "pipe",
    ipc(message) {
      if (message?.type === "listening") app.onListening(true);
    },
    onExit(_proc, exitCode) {
      app.exited = true;
      app.onListening(false);
      onAppExit(app, exitCode);
    },
  });
  pipeLines(app.proc.stdout, `[app ${short(sha)}]`, process.stdout);
  pipeLines(app.proc.stderr, `[app ${short(sha)}]`, process.stderr);
  log(`started ${short(sha)} (health on 127.0.0.1:${internalPort})`);
  return app;
}

async function waitHealthy(app) {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  const base = `http://127.0.0.1:${app.internalPort}`;
  while (Date.now() < deadline && !app.exited) {
    try {
      const [health, page, cfg] = await Promise.all(
        ["/health", "/", "/config"].map((p) => fetch(base + p, { signal: AbortSignal.timeout(3000) })),
      );
      if (health.ok && page.ok && cfg.ok) {
        app.healthy = true;
        return true;
      }
    } catch {
      // not listening yet
    }
    await Bun.sleep(300);
  }
  return false;
}

async function stopApp(app) {
  if (!app || app.exited) return;
  app.stopping = true;
  try {
    app.proc.send({ type: "shutdown" });
  } catch {
    app.proc.kill();
  }
  const inTime = await Promise.race([app.proc.exited.then(() => true), Bun.sleep(STOP_TIMEOUT_MS).then(() => false)]);
  if (!inTime) {
    logError(`${short(app.sha)} did not stop in time, killing it`);
    app.proc.kill(9);
    await app.proc.exited;
  }
}

// The previous release lets go of the public port and the new one opens it right away (with retries).
async function promote(candidate) {
  const previous = active;
  active = candidate;
  if (previous) await stopApp(previous);
  candidate.proc.send({ type: "listen" });
  const ok = await Promise.race([candidate.listening, Bun.sleep(LISTEN_TIMEOUT_MS).then(() => false)]);
  if (!ok) {
    await stopApp(candidate);
    active = null;
    if (previous) scheduleRestart(previous.sha); // fall back to the previous one
    throw new Error(`health check failed: ${short(candidate.sha)} could not open port ${PORT}`);
  }
  fs.writeFileSync(CURRENT_FILE, `${candidate.sha}\n`);
}

// ---------- crash recovery ----------

let restartDelay = 1000;
let restartTimer = null;

function onAppExit(app, exitCode) {
  if (app !== active || app.stopping || shuttingDown) return;
  logError(`${short(app.sha)} exited unexpectedly (code ${exitCode}), restarting in ${restartDelay / 1000}s`);
  scheduleRestart(app.sha);
}

function scheduleRestart(sha) {
  clearTimeout(restartTimer);
  restartTimer = setTimeout(async () => {
    if (shuttingDown || (active && !active.exited)) return;
    const app = await startApp(sha);
    try {
      if (!(await waitHealthy(app))) throw new Error("not healthy");
      await promote(app);
      restartDelay = 1000;
      log(`${short(sha)} is back up`);
    } catch {
      await stopApp(app);
      restartDelay = Math.min(restartDelay * 2, 30_000);
      scheduleRestart(sha);
    }
  }, restartDelay);
}

// ---------- building releases ----------

const isReady = (sha) => SHA_PATTERN.test(sha || "") && fs.existsSync(path.join(releaseDir(sha), READY_MARKER));

async function buildNumber(sha) {
  if ((await output([...GIT, "rev-parse", "--is-shallow-repository"]).catch(() => "false")) === "true") {
    await run("fetch", [...GIT, "fetch", "--quiet", "--unshallow", "origin"], { quiet: true }).catch(() => {});
  }
  return Number(await output([...GIT, "rev-list", "--count", sha]).catch(() => "0")) || null;
}

async function buildRelease(sha, { number = null, onStep = () => {} } = {}) {
  if (isReady(sha)) {
    log(`${short(sha)} is already built`);
    return;
  }
  log(`building ${number ? `#${number} ` : ""}(${short(sha)})`);
  const dir = releaseDir(sha);
  const archive = path.join(RELEASES_DIR, `${sha}.tar`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  try {
    await run("archive", [...GIT, "archive", "--format=tar", "-o", archive, sha], { quiet: true });
    // A relative path keeps GNU tar from reading "C:" in Windows paths as a remote host.
    await run("extract", ["tar", "-xf", path.relative(dir, archive)], { cwd: dir, quiet: true });
    onStep("install");
    await run("install", [process.execPath, "install", "--production", "--frozen-lockfile"], { cwd: dir });
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    if (pkg.scripts?.test) {
      onStep("test");
      await run("test", [process.execPath, "run", "test"], { cwd: dir });
    }
    fs.writeFileSync(path.join(dir, READY_MARKER), JSON.stringify({ builtAt: new Date().toISOString(), number }));
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  } finally {
    fs.rmSync(archive, { force: true });
  }
}

function pruneReleases(keepShas) {
  const releases = fs
    .readdirSync(RELEASES_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => ({ name: e.name, mtimeMs: fs.statSync(path.join(RELEASES_DIR, e.name)).mtimeMs }));
  for (const sha of releasesToPrune(releases, keepShas, KEEP_RELEASES)) {
    fs.rmSync(releaseDir(sha), { recursive: true, force: true });
    log(`removed old release ${short(sha)}`);
  }
}

// ---------- deploy ----------

let deploying = false;
let deployAgain = false;
let lastFailedSha = null;
let lastDeploy = null;
const queuedShas = new Set();
const STEP_LABELS = { install: "Installing dependencies…", test: "Running tests…", start: "Starting…" };

function trackStep(sha, step) {
  if (lastDeploy?.commit === sha) lastDeploy.step = step;
  reporter.step(sha, STEP_LABELS[step] || step);
}

function requestDeploy(reason, { retryFailed = false } = {}) {
  if (deploying) {
    deployAgain = true;
    return;
  }
  deploying = true;
  (async () => {
    try {
      do {
        deployAgain = false;
        await deployLatest(reason, retryFailed);
        reason = "queued push";
      } while (deployAgain && !shuttingDown);
    } finally {
      deploying = false;
    }
  })();
}

async function deployLatest(reason, retryFailed) {
  const started = Date.now();
  let sha;
  let reported = false;
  try {
    await run("fetch", [...GIT, "fetch", "--quiet", "origin", BRANCH], { quiet: true });
    sha = await output([...GIT, "rev-parse", "FETCH_HEAD"]);
    if (active && !active.exited && sha === active.sha) return;
    if (sha === lastFailedSha && !retryFailed) return;
    log(`deploying ${short(sha)} (${reason}), live is ${short(active?.sha)}`);

    // Never throw away work: the checkout only moves when it has no local edits.
    if (await output([...GIT, "status", "--porcelain", "--untracked-files=no"])) {
      throw new Error("the checkout has local changes; commit or discard them first");
    }
    const previousHead = await output([...GIT, "rev-parse", "HEAD"]);
    const supervisorChanged = await output([...GIT, "diff", "--name-only", previousHead, sha, "--", "deploy"]);
    await run("checkout", [...GIT, "reset", "--quiet", "--hard", sha], { quiet: true });

    const number = await buildNumber(sha);
    lastDeploy = { commit: sha, number, state: "building", step: "prepare", error: null, startedAt: new Date(started).toISOString(), finishedAt: null };
    queuedShas.delete(sha);
    for (const skipped of queuedShas) reporter.skipped(skipped);
    queuedShas.clear();
    reporter.started(sha, number);
    reported = true;

    await buildRelease(sha, { number, onStep: (step) => trackStep(sha, step) });
    trackStep(sha, "start");
    const candidate = await startApp(sha);
    if (!(await waitHealthy(candidate))) {
      await stopApp(candidate);
      throw new Error("health check failed: the new release did not answer on /health, / and /config");
    }
    await promote(candidate);
    lastFailedSha = null;
    pruneReleases([sha]);
    const seconds = Math.round((Date.now() - started) / 1000);
    Object.assign(lastDeploy, { state: "live", step: null, finishedAt: new Date().toISOString() });
    reporter.live(sha, number, seconds);
    log(`${short(sha)} is live (${seconds}s)`);
    if (supervisorChanged) log("this commit changed deploy/; restart the server in Pelican to run the new supervisor");
  } catch (error) {
    lastFailedSha = sha || lastFailedSha;
    logError(`deploy of ${short(sha)} failed: ${error.message}. ${short(active?.sha)} stays live.`);
    if (lastDeploy?.commit === sha) {
      Object.assign(lastDeploy, { state: "failed", error: error.message.replace(/:[\s\S]*$/, ""), finishedAt: new Date().toISOString() });
    }
    if (reported) reporter.failed(sha, failureSummary(error));
  }
}

async function pollRemote() {
  if (deploying || shuttingDown) return;
  try {
    const line = await output([...GIT, "ls-remote", "origin", `refs/heads/${BRANCH}`]);
    const sha = line.split(/\s+/)[0];
    if (SHA_PATTERN.test(sha) && sha !== active?.sha && sha !== lastFailedSha) requestDeploy("poll");
  } catch (error) {
    logError(`poll failed: ${error.message}`);
  }
}

// ---------- internal control HTTP (the release forwards /__deploy/* here) ----------

const text = (body, status) => new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

async function handleWebhook(req) {
  if (!SECRET) return text("Not found", 404);
  if (req.method !== "POST") return text("Method not allowed", 405);
  const rawBody = await req.text();
  if (!verifySignature(SECRET, rawBody, req.headers.get("x-hub-signature-256"))) {
    logError("rejected a webhook with a bad signature");
    return text("Bad signature", 401);
  }
  const event = req.headers.get("x-github-event");
  if (event === "ping") return text("pong", 200);
  let payload;
  try {
    const json = rawBody.startsWith("payload=") ? new URLSearchParams(rawBody).get("payload") : rawBody;
    payload = JSON.parse(json);
  } catch {
    return text("Invalid payload", 400);
  }
  const sha = pushedCommit(event, payload, BRANCH);
  if (!sha) return text("Ignored", 202);
  if (!AUTO_DEPLOY) return text("Automatic deploys are off", 202);
  log(`webhook: push of ${short(sha)} to ${BRANCH}`);
  if (sha !== active?.sha) {
    queuedShas.add(sha);
    reporter.queued(sha);
  }
  requestDeploy("webhook", { retryFailed: true });
  return text("Deploy queued", 202);
}

function handleStatus() {
  let release = null;
  try {
    release = active ? JSON.parse(fs.readFileSync(path.join(releaseDir(active.sha), READY_MARKER), "utf8")) : null;
  } catch {}
  return Response.json(
    {
      supervisor: supervisorInfo,
      live: active ? { commit: active.sha, healthy: active.healthy, ...release } : null,
      deploying,
      lastDeploy,
      lastFailedCommit: lastFailedSha,
      githubStatus: reporter.enabled,
      branch: BRANCH,
      autoDeploy: AUTO_DEPLOY,
      webhook: Boolean(SECRET),
      pollSeconds: AUTO_DEPLOY ? POLL_SECONDS : 0,
    },
    { headers: { "cache-control": "no-store" } },
  );
}

// ---------- startup and shutdown ----------

async function startInitialRelease() {
  const recorded = fs.existsSync(CURRENT_FILE) ? fs.readFileSync(CURRENT_FILE, "utf8").trim() : null;
  const candidates = [...new Set([recorded, await output([...GIT, "rev-parse", "HEAD"])])].filter(Boolean);
  for (const sha of candidates) {
    const building = !isReady(sha);
    const started = Date.now();
    let number = null;
    try {
      if (building) {
        number = await buildNumber(sha);
        reporter.started(sha, number);
        await buildRelease(sha, { number, onStep: (step) => reporter.step(sha, STEP_LABELS[step]) });
      }
      const app = await startApp(sha);
      if (await waitHealthy(app)) {
        await promote(app);
        if (building) reporter.live(sha, number, Math.round((Date.now() - started) / 1000));
        return;
      }
      await stopApp(app);
      logError(`${short(sha)} did not become healthy`);
      if (building) reporter.failed(sha, "Health check failed");
    } catch (error) {
      logError(`could not start ${short(sha)}: ${error.message}`);
      if (building) reporter.failed(sha, failureSummary(error));
    }
  }
  throw new Error("no release could be started");
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${signal} received, stopping`);
  clearTimeout(restartTimer);
  await stopApp(active);
  process.exit(0);
}

async function main() {
  fs.mkdirSync(RELEASES_DIR, { recursive: true });
  supervisorInfo.startedFromCommit = await output([...GIT, "rev-parse", "HEAD"]).catch(() => null);
  const githubToken = (env.GITHUB_STATUS_TOKEN || "").trim();
  const githubRepo = parseGithubRepo(await output([...GIT, "config", "--get", "remote.origin.url"]).catch(() => ""));
  reporter = createReporter({ token: githubToken, repo: githubRepo, publicUrl: env.PUBLIC_URL, apiUrl: env.GITHUB_API_URL || undefined });
  if (githubToken && !githubRepo) logError("GITHUB_STATUS_TOKEN is set, but origin is not a GitHub repository; GitHub status is off");
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  const control = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === "/__deploy/github") return handleWebhook(req);
      if (pathname === "/__deploy/status") return handleStatus();
      return text("Not found", 404);
    },
  });
  controlUrl = `http://127.0.0.1:${control.port}`;
  log(`port ${PORT}, branch ${BRANCH}, auto deploy ${AUTO_DEPLOY ? "on" : "off"}, webhook ${SECRET ? "on" : "off"}, poll ${AUTO_DEPLOY && POLL_SECONDS > 0 ? `${POLL_SECONDS}s` : "off"}, github status ${reporter.enabled ? "on" : "off"}`);

  await startInitialRelease();
  console.log(`Server running on port ${PORT}`);
  pruneReleases([active.sha]);

  if (AUTO_DEPLOY) {
    requestDeploy("startup check");
    if (POLL_SECONDS > 0) setInterval(pollRemote, POLL_SECONDS * 1000);
  }
}

main().catch((error) => {
  logError(`fatal: ${error.message}`);
  process.exit(1);
});
