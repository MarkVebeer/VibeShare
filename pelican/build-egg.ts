// Generates egg-vibeshare.json (and embeds install.sh, escaped).
// Run: bun run egg
import { join } from "node:path";

const dir = import.meta.dir;
const v = (sort: number, name: string, env_variable: string, default_value: string, description: string, rules: string[], user_editable = true) => ({
  sort, name, description, env_variable, default_value, user_viewable: true, user_editable, rules,
});

const egg = {
  _comment: "DO NOT EDIT: FILE GENERATED AUTOMATICALLY BY PANEL",
  meta: { version: "PLCN_v3", update_url: "https://raw.githubusercontent.com/MarkVebeer/VibeShare/main/pelican/egg-vibeshare.json" },
  exported_at: "2026-12-01T12:00:00+00:00",
  name: "VibeShare",
  author: "github.com/MarkVebeer",
  uuid: "5f0c2a8e-7b1d-4c39-9e64-2d8a1b7f3c55",
  description:
    "VibeShare: low latency peer-to-peer screen sharing for classroom displays, running on Bun. The server only does WebRTC signaling; video goes directly between browsers. Pushes to the Git branch are installed, tested and deployed automatically. Put a reverse proxy with HTTPS and WebSocket support in front of the allocation and set PUBLIC_URL to that address.",
  icon: null,
  tags: ["webrtc", "screen-share", "p2p", "bun"],
  features: [],
  docker_images: { "Bun Latest": "ghcr.io/pelican-eggs/yolks:bun_latest" },
  file_denylist: [],
  startup_commands: { Default: "bun deploy/supervisor.js" },
  config: { files: "{}", startup: JSON.stringify({ done: "Server running on port" }, null, 4), logs: "{}", stop: "^C" },
  scripts: {
    installation: { script: await Bun.file(join(dir, "install.sh")).text(), container: "oven/bun:1-debian", entrypoint: "bash" },
  },
  variables: [
    v(1, "Public URL", "PUBLIC_URL", "", "The HTTPS address of the reverse proxy without a trailing slash, for example https://share.example.com. The share page needs HTTPS; plain HTTP requests to /share are redirected here. Also used for the viewer link and GitHub deploy links.", ["nullable", "url"]),
    v(0, "Language", "LANGUAGE", "en", "Language of the viewer and share pages: en (English) or hu (Hungarian). A single page can still be opened in the other language with ?lang=en or ?lang=hu.", ["required", "string", "in:en,hu"]),
    v(0, "Login Username", "AUTH_USERNAME", "", "Username for the login page. Leave empty to ask for the password only.", ["nullable", "string", "max:64"]),
    v(0, "Login Password", "AUTH_PASSWORD", "", "Password for the login page. Leave empty to turn the login off. Changing it signs everyone out.", ["nullable", "string", "max:128"]),
    v(0, "Login Required For", "AUTH_SCOPE", "share", "share: only the share page needs a login; anyone can watch the viewer link. all: every page needs a login (each TV signs in once and stays signed in).", ["required", "string", "in:share,all"]),
    v(0, "Login Session Days", "AUTH_SESSION_DAYS", "365", "How many days a sign-in is remembered on a device.", ["required", "integer", "min:1", "max:3650"]),
    v(2, "Trust Proxy", "TRUST_PROXY", "auto", "Read the visitor IP and protocol from X-Forwarded-For / X-Forwarded-Proto. auto: only when the connection comes from a private or loopback address (the reverse proxy).", ["required", "string", "in:auto,true,false"]),
    v(3, "Extra HTTPS Port", "HTTPS_PORT", "0", "A second port with a self-signed certificate, only for running without a reverse proxy. Keep 0 behind a reverse proxy.", ["required", "integer", "min:0", "max:65535"]),
    v(4, "STUN Servers", "STUN_URLS", "stun:stun.l.google.com:19302,stun:stun.cloudflare.com:3478", "Comma separated STUN URLs for NAT traversal when viewers are outside the sharer's network.", ["nullable", "string", "max:512"]),
    v(5, "TURN URL", "TURN_URL", "", "Optional TURN server (turn:host:3478) for networks where a direct connection is impossible. Only that traffic is relayed.", ["nullable", "string", "max:512"]),
    v(6, "TURN Username", "TURN_USER", "", "Username for the TURN server.", ["nullable", "string", "max:128"]),
    v(7, "TURN Password", "TURN_PASS", "", "Password for the TURN server.", ["nullable", "string", "max:256"]),
    v(8, "Git Repository", "GIT_REPO", "https://github.com/MarkVebeer/VibeShare.git", "Repository to install and update from.", ["required", "string"], false),
    v(9, "Git Branch", "GIT_BRANCH", "main", "Branch to install from and deploy automatically on every push.", ["required", "string"], false),
    v(10, "Automatic Deploys", "AUTO_DEPLOY", "true", "Deploy every push to the Git branch. Set to false to stay on the installed commit.", ["required", "string", "in:true,false"]),
    v(11, "Deploy Webhook Secret", "DEPLOY_WEBHOOK_SECRET", "", "Secret of the GitHub webhook pointing at PUBLIC_URL/__deploy/github, so pushes deploy within seconds. Leave empty to rely on polling only.", ["nullable", "string", "max:256"]),
    v(12, "Deploy Poll Interval", "DEPLOY_POLL_SECONDS", "120", "How often, in seconds, to check the branch for new commits in case a webhook is missed. 0 turns polling off.", ["required", "integer", "min:0", "max:86400"]),
    v(13, "GitHub Status Token", "GITHUB_STATUS_TOKEN", "", "Fine-grained GitHub token for this repository only, with Commit statuses and Deployments set to Read and write. Shows deploy status next to each commit. Leave empty to turn this off.", ["nullable", "string", "max:255"]),
  ].map((variable, i) => ({ ...variable, sort: i + 1 })),
};

await Bun.write(join(dir, "egg-vibeshare.json"), JSON.stringify(egg, null, 4) + "\n");
console.log("pelican/egg-vibeshare.json written");
