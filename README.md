<div align="center">

# VibeShare

**Screen sharing for classroom boards and TVs, with one saved link.**
Low latency, peer-to-peer video, displays that heal themselves.

[![Bun](https://img.shields.io/badge/runtime-Bun-f9f1e1?logo=bun&logoColor=black)](https://bun.sh)
[![WebRTC](https://img.shields.io/badge/video-WebRTC%20P2P-1a7f53)](#how-it-works)
[![Pelican](https://img.shields.io/badge/deploy-Pelican%20egg-3b82f6)](#pelican-panel)
[![Test](https://github.com/MarkVebeer/VibeShare/actions/workflows/test.yml/badge.svg)](https://github.com/MarkVebeer/VibeShare/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

</div>

---

Open `/share` on the teacher's computer and share the screen with one click. Every board, TV and projector that has the viewer link open shows the picture right away. If another computer starts sharing, it **takes over** the picture everywhere. Nobody ever has to touch the TVs.

## Features

- 🎯 **One link on the TV.** The viewer page `/` never changes. When nothing is shared it shows "Waiting for a share…", and the picture appears on its own as soon as someone shares.
- ⚡ **Low latency.** WebRTC straight from the sharer to the displays, H264 hardware encoding, minimal jitter buffer.
- 🔀 **Feed takeover.** A new sharer replaces the previous one, and displays switch without a black flash.
- 📈 **Content-aware bitrate.** Little for static content (slides, code), up to the configured ceiling for video, and each viewer gets what its own network can carry.
- 🖥️ **Defaults to the monitor's settings.** Native resolution and refresh rate, adjustable in the UI.
- 🛟 **Very stable.** Video keeps flowing through server restarts and deploys, and displays recover from every failure on their own.
- 🚀 **Pelican egg and automatic deploys.** Each push is tested, then deployed. If anything fails, the previous version stays live.
- 🔒 **Works behind a reverse proxy** (Caddy, nginx, Nginx Proxy Manager) with HTTPS and WebSocket.
- 🌐 **English and Hungarian UI**, chosen in Pelican (`LANGUAGE`) or per page with `?lang=`.
- 🔑 **Optional login for sharing** with a username and password set in Pelican. Only the share page asks for it by default; anyone can watch.
- 📺 **Always fullscreen** on the TVs: any remote button goes fullscreen, and installed as an app it starts fullscreen.
- ⏩ **Catch-up:** a display that falls behind live jumps back to live on its own, without a black frame.
- 🧮 **One encode for all displays:** the teacher's PC encodes the screen once and every display gets the same stream, so adding displays barely adds load. Devices that can't do it fall back to classic WebRTC on their own.

## How it works

<p align="center">
  <img src="docs/architecture.svg" width="880" alt="Video goes from the teacher's PC straight to every display over a separate WebRTC connection per viewer; only WebSocket signaling passes through the Bun server.">
</p>

The server only introduces the browsers to each other (signaling): who is sharing, who is watching, and which connection goes where. Video never passes through it. The sharer opens one direct connection per viewer (a star topology), because every hop in between would add latency. The server and the proxy therefore need almost no bandwidth, and if they go down, a running share keeps playing.

## One encode for all displays

With classic WebRTC every connection runs its own video encoder, so 6 displays mean 6 encodes on the teacher's PC. The GPU only has a few hardware encoder sessions; after those the encoding falls back to the CPU and the PC chokes, typically after 2–3 displays.

So by default (**Transport: Auto** on the share page) VibeShare encodes once with **WebCodecs** and sends the same encoded frames to every display over the existing peer-to-peer connection (a data channel). Each display decodes them with WebCodecs and shows every frame as soon as it is decoded.

- **Codec choice per display:** each display reports what it can decode; the sharer picks a codec both sides support, hardware first (H264, then VP9, VP8, AV1). Displays on the same codec share one encoder.
- **Automatic fallback:** a display without WebCodecs (older TV browsers), without a common codec, or whose decoder fails, uses classic WebRTC in the same room. The share page's **Mode** column shows which display uses what.
- **Slow displays don't slow the others:** a display whose connection backs up skips frames until the next keyframe; the rest keep full speed. A display whose decoder falls behind resets it and continues from a fresh keyframe, back at live.
- **Audio** still goes as a normal WebRTC track.
- **Back to the old behaviour:** set **Transport** to "WebRTC (one encode per viewer)" on the share page.

Encoding on the teacher's PC and decoding on a TV are separate capabilities: a PC that can encode doesn't mean a TV can decode. Plain Chromium builds often ship without H264, and older Samsung Tizen browsers predate WebCodecs. Open **`/probe`** on each TV and on the teacher's PC: it shows what the device can decode and encode (hardware or software), runs a short speed test, and lists every device's report at the bottom, so you can read all TVs' results on the teacher's PC. The speed test's encode figure is a rough indicator; the decode figure is the one that matters for a TV.

**Rolling back completely:** the last version without this mode is tagged `v1-webrtc` on GitHub. To return to it, revert the newer commits and push (`git revert --no-commit v1-webrtc..HEAD`, then `git commit` and `git push`). Pelican deploys the push on its own.

## Quick start (local machine)

```bash
bun install
bun start
```

The console prints the addresses:

| | Address |
|---|---|
| 📺 **Watch** (save this on the TV) | `http://<server-ip>:8080/` |
| 🧑‍🏫 **Share** from another computer | `https://<server-ip>:8443/share` (self-signed certificate; accept it once) |
| 🧑‍🏫 **Share** on the server machine | `http://localhost:8080/share` |

Browsers only allow screen sharing over HTTPS, so a plain HTTP request for `/share` redirects to HTTPS on its own.

For a Hungarian UI, start with `LANGUAGE=hu bun start`, or add `?lang=hu` to any page.

## Pelican Panel

The repository ships a ready-made egg: [`pelican/egg-vibeshare.json`](pelican/egg-vibeshare.json). It uses the Bun image and starts with `bun deploy/supervisor.js`.

1. In the admin area open **Eggs → Import** and import from this URL:
   ```
   https://raw.githubusercontent.com/MarkVebeer/VibeShare/main/pelican/egg-vibeshare.json
   ```
2. Create a server with this egg. **One allocation is enough**; the port comes from `SERVER_PORT`. 256 MB of RAM is plenty.
3. On the **Startup** tab fill in **Public URL** (for example `https://share.example.com`) and pick a **Language** (`en` or `hu`). To protect the share page, set **Login Username** and **Login Password** (see [Login](#login)). Keep **Extra HTTPS Port** at `0`.
4. Press **Install**, then **Start**. The first start installs and tests the app, which takes a few seconds. The `Server running on port` line means it is ready.
5. Put a [reverse proxy](#reverse-proxy) in front of it.

## Fullscreen on the TVs

The viewer page always aims for fullscreen. Browsers only allow fullscreen after a user action, so:

- **On open** it tries right away (some TV browsers allow it).
- **Any button** on the remote (or a click/touch) switches to fullscreen. The **back** button still leaves fullscreen as usual, and the next button press goes back into it.
- A hint ("Press any button for full screen") shows for a few seconds when the page isn't fullscreen.
- **Starting fullscreen with no button press at all:** install the viewer link as an app. In Chrome / Edge / Android TV use **Install app** or **Add to home screen**; the app opens fullscreen every time (the page ships a web app manifest with `display: fullscreen`). Installing needs HTTPS, so use the reverse proxy address. Alternatively start the browser in kiosk mode, e.g. `chrome --kiosk https://share.example.com/`.

Self-healing keeps fullscreen too: a stuck display first rebuilds its connection in place, and only reloads the page (which leaves fullscreen) after two minutes without a picture.

## Latency and catch-up

Some TVs play behind live because their browser's decoder can't keep up, while a laptop on the same network is fine. Live WebRTC video can't simply be played faster (browsers ignore `playbackRate` for live streams), so VibeShare handles it differently:

1. **Every display measures how far behind it is**: the time from a packet's arrival to the decoded frame (jitter buffer + decode). On a LAN that is normally 10–40 ms.
2. **Catch-up:** above 150 ms for 2 s, it asks for a minimal jitter buffer again. If it is still behind after 5 s, it builds a fresh connection **next to the current one**. The fresh stream starts at live and plays in a hidden video element, then swaps to the front, so the jump to live has no black frame. At most one catch-up per 20 s, and at most 3 per 2 minutes.
3. **Slow TVs get a lighter stream, the others don't:** if a display stays behind or decodes clearly fewer frames than are sent, the sharer lowers the bitrate, then the resolution, and caps the frame rate **for that display only**, near what it can decode. The cap is given back step by step once the display keeps up.

The share page shows it per viewer in the **Viewer side** column: decoded fps, `lag`, dropped frames, `cap` (frame rate cap) and `↻` (catch-ups). On a TV, add `?debug` to the link to see the same numbers. If a TV is still slow, try a lower resolution or 30 fps on the share page, or another codec (some TVs decode VP8 with less delay than H264).

## Login

Set a password (`AUTH_PASSWORD`, on Pelican **Login Password**) and the share page asks for it; by default the viewer link stays open to everyone. Without a password there is no login.

- **Username:** `AUTH_USERNAME`. Leave it empty to ask for the password only.
- **What is protected:** `AUTH_SCOPE=share` (default) protects only the share page: anyone can watch the viewer link, but only a signed-in browser can start sharing. `all` protects every page, the viewer link too (each TV signs in once).
- **Stays signed in:** a sign-in is remembered for `AUTH_SESSION_DAYS` (365 by default), across server restarts and deploys. A TV signs in once with the remote, and after that the saved link keeps working.
- **Signing everyone out:** change the password. Every existing sign-in stops working.
- **Brute force:** after 5 wrong attempts in 10 minutes an address is locked out for 10 minutes.
- **Log out:** the share page has a **Log out** link, or open `/logout`.

Sign in over HTTPS (behind the reverse proxy), so the password doesn't travel in plain text. The supervisor's health check and the GitHub webhook (`/__deploy/github`, which has its own signature) never need a sign-in.

## Reverse proxy

The proxy provides HTTPS, which the share page requires. It must also pass the **WebSocket** (`/ws`) through. Video does not go through the proxy.

<details open>
<summary><b>Caddy</b> (handles WebSocket on its own)</summary>

```caddy
share.example.com {
    reverse_proxy 10.0.0.5:8080
}
```
</details>

<details>
<summary><b>nginx</b></summary>

```nginx
server {
    listen 443 ssl http2;
    server_name share.example.com;
    # ssl_certificate ...;

    location / {
        proxy_pass http://10.0.0.5:8080;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 1h;
        proxy_buffering off;
    }
}
```
</details>

<details>
<summary><b>Nginx Proxy Manager</b></summary>

Add a Proxy Host pointing at the server's IP and port, turn on **Websockets Support**, and on the SSL tab request a Let's Encrypt certificate with **Force SSL**.
</details>

Behind the proxy, save `https://share.example.com/` on the TVs and share from `https://share.example.com/share`.

The server accepts the `X-Forwarded-For` and `X-Forwarded-Proto` headers when the connection comes from a private or loopback address (`TRUST_PROXY=auto`). This matters for more than logging. When the proxy and the computers share a LAN, the browser uses that address to build a direct LAN connection even if the school network blocks mDNS.

## Automatic deploys

[`deploy/supervisor.js`](deploy/supervisor.js) deploys every new commit on `GIT_BRANCH` by itself. With a webhook it reacts right away; without one it checks the branch every `DEPLOY_POLL_SECONDS`.

```
push ─▶ releases/<commit> ─▶ bun install ─▶ bun test ─▶ start on an internal port ─▶ /health OK ─▶ switch
                                   │              │                                       │
                                   └──────────────┴────── on failure the previous release keeps running
```

- **Switch:** the previous release lets go of the public port and the new one opens it immediately. There is no HTTP proxy in front of the release, because it would add latency to the WebSocket too. In testing, browsers reconnected within 135 ms, and P2P video was never interrupted.
- **Crashes:** the supervisor restarts the app.
- **Retention:** the **last three** releases stay in `releases/`.
- **Status:** `<PUBLIC_URL>/__deploy/status`.

### Webhook (instant deploys)

1. Pick a long random secret, enter it as **Deploy Webhook Secret** in Pelican, and restart the server.
2. On GitHub open **Settings → Webhooks → Add webhook**.
3. **Payload URL:** `<PUBLIC_URL>/__deploy/github`, **Content type:** `application/json`, **Secret:** the same secret, **Just the push event**.

### GitHub status (optional)

Create a fine-grained token for this repository only, with **Commit statuses** and **Deployments** set to **Read and write**, and enter it as **GitHub Status Token**. Every commit then shows whether it is building, live or failed, and a **production** deployment appears in the repository sidebar.

### Good to know

- A change to `deploy/` reaches the app, but the running supervisor only loads its new code when the server restarts. The console says so.
- Set **Automatic Deploys** to `false` to stay on the installed commit.
- **Rolling back:** revert and push. Without a commit: stop the server, write an older commit from `releases/` into `releases/current`, set **Automatic Deploys** to `false`, and start it.

## Quality and bitrate

The **max bitrate** on the share page is **only a ceiling**. The actual value depends on two things:

| | Based on | What it sets |
|---|---|---|
| **Content** | A motion detector measures how much of a 64×36 sample changes, and how often. | **Static** (slides, code): 35% of the ceiling, max 30 fps, sharp resolution. **Medium** (scrolling): 60%. **Motion** (video): 100%, keeps the frame rate. |
| **Each viewer's network** | Packet loss, dropped frames and real freezes from the viewer's feedback. | Cuts 30% immediately on trouble, then gives back 10% every 2 s. On a large drop it also lowers the resolution. |

An optional **total upload limit** is split between the viewers. Content detection can be overridden by hand ("Text / slides" or "Video / motion").

## Stability

| What happens | Result |
|---|---|
| The server restarts or a deploy runs | Video keeps flowing. Browsers reconnect in a moment, and TVs don't drop to the waiting screen. |
| A viewer's connection breaks | ICE restart; if that doesn't help, a new connection. After 4 s of silence the heartbeat requests a new connection. |
| A display falls behind live | It catches up on its own with a seamless reconnect, see [Latency and catch-up](#latency-and-catch-up). |
| No picture for 30 s while the server is reachable | The display rebuilds its connection in place (stays fullscreen); after 2 minutes it reloads the page. |
| The sharer clicks the browser's "Stop sharing" button | TVs show the waiting screen and switch to the next share on their own. |
| The school network blocks mDNS | A direct connection is also attempted with the LAN IP the server saw. |

The viewer page is written for old smart TV browsers too: a classic script with ES2017 syntax.

## Configuration

On Pelican these are on the **Startup** tab; elsewhere use environment variables.

| Variable | Default | |
|---|---|---|
| `SERVER_PORT` / `PORT` | `8080` | public HTTP port |
| `PUBLIC_URL` | – | the reverse proxy's HTTPS address |
| `LANGUAGE` | `en` | UI language: `en` or `hu` (a page can still use `?lang=`) |
| `AUTH_USERNAME` | – | login username (empty: password only) |
| `AUTH_PASSWORD` | – | login password; empty turns the login off |
| `AUTH_SCOPE` | `share` | `share`: only the share page needs a login (anyone can watch), `all`: every page |
| `AUTH_SESSION_DAYS` | `365` | how long a sign-in is remembered |
| `TRUST_PROXY` | `auto` | accept `X-Forwarded-*` (`auto` / `true` / `false`) |
| `HTTPS_PORT` | `8443` | own HTTPS port for running on a LAN without a proxy, `0` = off (`0` on Pelican) |
| `TLS_CERT`, `TLS_KEY` | – | own certificate for the HTTPS port (otherwise self-signed into `certs/`) |
| `STUN_URLS` | Google, Cloudflare | comma separated |
| `TURN_URL`, `TURN_USER`, `TURN_PASS` | – | only if a strict NAT across the internet blocks direct connections |
| `SHARER_GRACE_MS` / `VIEWER_GRACE_MS` | `8000` / `10000` | how long a disconnected client is waited for |
| `GIT_BRANCH` | `main` | deploy branch |
| `AUTO_DEPLOY` | `true` | automatic deploys |
| `DEPLOY_WEBHOOK_SECRET` | – | GitHub webhook secret |
| `DEPLOY_POLL_SECONDS` | `120` | polling interval, `0` = off |
| `GITHUB_STATUS_TOKEN` | – | commit status and deployments on GitHub |

## Troubleshooting

| Symptom | What to do |
|---|---|
| The "Start sharing" button is greyed out | You are not on HTTPS. Behind a proxy check `PUBLIC_URL`; locally use the `:8443` address. |
| The share page is stuck on "server: reconnecting…" | The proxy doesn't pass the WebSocket. nginx needs the `Upgrade` / `Connection` headers. |
| No picture on the TV, and the viewer isn't `connected` in the sharer's table | The two machines can't reach each other. Are they on the same network? Across the internet you may need `TURN_URL`. |
| The picture stutters or is blurry | Check the **Limit** column on the share page. `cpu` means the sharing computer is too weak, so lower the resolution or frame rate. `bandwidth` means the network is tight. |
| A push wasn't deployed | The `[deploy]` lines in the console name the failed step; the previous release keeps running. |
| Exact numbers on the TV | Add `?debug` to the viewer link. |
| Sharing gets choppy with more than 2–3 displays | Check the **Mode** column: displays on `WebRTC` each cost a separate encode. Open `/probe` on them to see why (no WebCodecs, no common codec), and keep **Transport** on Auto. |
| A display shows `WebRTC` though it should do one-encode | Its browser can't decode a codec the teacher's PC can encode. `/probe` on both shows the overlap; a Chromium build without H264 still works with VP8/VP9 if the TV decodes those. |
| A TV is noticeably behind the others | See the **Viewer side** column: a high `lag` with a `cap` means its decoder is the bottleneck. Lower the resolution or fps, or try VP8. |
| The TV doesn't go fullscreen on open | Browsers need a button press first; press any button, or install the link as an app (see [Fullscreen on the TVs](#fullscreen-on-the-tvs)). |
| "Too many attempts" on the login page | Wait 10 minutes, or restart the server to clear the lockout. |
| A TV suddenly shows the login page | Only with `AUTH_SCOPE=all`: the password was changed or the sign-in expired (`AUTH_SESSION_DAYS`). Sign in once more. |

To measure latency, share the `/clock` page and take one photo of the monitor and the TV together. The difference between the two numbers is the end-to-end latency.

## Development

```bash
bun run dev      # server with watch-mode reload
bun test         # tests
bun run egg      # regenerate the Pelican egg from pelican/build-egg.ts
bun scripts/make-icons.ts   # redraw the app icons
```

```
src/          Bun server: HTTP, signaling, login, reverse proxy support, i18n, certificates
public/       browser code: sharer (sharer.js, abr.js, wc-sender.js), viewer (viewer.js, wc-receiver.js),
              shared (wc-wire.js framing, wc-caps.js codec detection), /probe page
deploy/       supervisor: automatic deploys, webhook, GitHub status
pelican/      Pelican egg and install script
scripts/      icon generator
docs/         diagrams
```

**Translations** live in [`src/i18n.ts`](src/i18n.ts). Pages use `{{key}}` tokens that the server fills in, and scripts call `VS.t("key")`. To add a language, add it to `LANGS`, copy the `en` block and translate it, then add the code to the **Language** variable in `pelican/build-egg.ts`. The tests check that every language has the same keys and placeholders, and that every key used in the pages and scripts exists.

GitHub Actions runs the tests on every push and pull request, and checks that the egg is up to date with `pelican/build-egg.ts`.

## License

[MIT](LICENSE)
