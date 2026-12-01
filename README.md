<div align="center">

# VibeShare

**Képernyőmegosztás táblára és TV-re, egyetlen elmentett linkkel.**
Kis késleltetés, P2P videó, magától javuló kijelzők.

[![Bun](https://img.shields.io/badge/runtime-Bun-f9f1e1?logo=bun&logoColor=black)](https://bun.sh)
[![WebRTC](https://img.shields.io/badge/video-WebRTC%20P2P-1a7f53)](#hogyan-működik)
[![Pelican](https://img.shields.io/badge/deploy-Pelican%20egg-3b82f6)](#pelican-panel)
[![Test](https://github.com/MarkVebeer/VibeShare/actions/workflows/test.yml/badge.svg)](https://github.com/MarkVebeer/VibeShare/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

</div>

---

A tanári gépen megnyitod a `/share` oldalt, és egy kattintással megosztod a képernyőt. Minden tábla, TV és projektor, amelyiken a nézői link meg van nyitva, azonnal mutatja a képet. Ha egy másik gép indít megosztást, **átveszi a képet** mindenhol. A TV-ken így soha nem kell semmit állítani.

## Mit tud

- 🎯 **Egy link a TV-re.** A nézői oldal `/` örökre ugyanaz. Ha nincs adás, „Várakozás megosztásra…” látszik, és amint valaki megoszt, magától megjelenik a kép.
- ⚡ **Kis késleltetés.** WebRTC közvetlenül a megosztótól a kijelzőkig, H264 hardveres kódolással és minimális jitter bufferrel.
- 🔀 **Feed-átvétel.** Az új megosztó kiszorítja a régit, a kijelzők fekete villanás nélkül váltanak.
- 📈 **Tartalomfüggő bitrate.** Állóképnél (slide, kód) keveset küld, videónál felmegy a beállított plafonig, és minden néző a saját hálózatához kapja.
- 🖥️ **A monitor beállításai az alapértékek.** Natív felbontás és frissítési frekvencia, ami a felületen felülírható.
- 🛟 **Ultra stabil.** Ha a szerver újraindul vagy deploy fut, a videó megy tovább. A kijelzők minden hibából maguktól visszaállnak.
- 🚀 **Pelican egg és automatikus deploy.** Push után teszt, majd élesítés. Ha valami elbukik, a régi verzió marad.
- 🔒 **Reverse proxy mögött** (Caddy, nginx, Nginx Proxy Manager) HTTPS-sel és WebSockettel működik.

## Hogyan működik

<p align="center">
  <img src="docs/architecture.svg" width="880" alt="A videó a tanári gépről közvetlenül, nézőnként külön WebRTC kapcsolaton megy minden kijelzőre; a Bun szerveren csak a WebSocket signaling halad át.">
</p>

A szerver csak összekapcsolja a böngészőket (signaling): ki oszt meg, kik nézik, és melyik kapcsolat hova menjen. A videó soha nem megy át rajta. A megosztó gép nézőnként egy közvetlen kapcsolatot nyit (csillag topológia), mert minden közbeiktatott lépés késleltetést jelentene. A szervernek és a proxynak így alig kell sávszélesség, és ha leállnak, a már futó adás megy tovább.

## Gyorsstart (helyi gépen)

```bash
bun install
bun start
```

A konzol kiírja a címeket:

| | Cím |
|---|---|
| 📺 **Nézés** (ezt mentsd el a TV-n) | `http://<szerver-ip>:8080/` |
| 🧑‍🏫 **Megosztás** másik gépről | `https://<szerver-ip>:8443/share` (self-signed cert, első alkalommal „Továbblépés”) |
| 🧑‍🏫 **Megosztás** a szerver gépen | `http://localhost:8080/share` |

A böngésző csak HTTPS-en enged képernyőt megosztani, ezért a sima HTTP-n kért `/share` magától átirányít HTTPS-re.

## Pelican Panel

A repó tartalmaz egy kész egget: [`pelican/egg-vibeshare.json`](pelican/egg-vibeshare.json). A Bun image-et használja, és `bun deploy/supervisor.js`-sel indul.

1. Az admin felületen **Eggs → Import**, URL-ről:
   ```
   https://raw.githubusercontent.com/MarkVebeer/VibeShare/main/pelican/egg-vibeshare.json
   ```
2. Hozz létre egy szervert ezzel az egg-gel. **Egy allocation elég**, a port a `SERVER_PORT`-ból jön. 256 MB RAM bőven sok.
3. A **Startup** fülön töltsd ki a **Public URL**-t (pl. `https://share.example.com`). Az **Extra HTTPS Port** maradjon `0`.
4. **Install**, majd **Start**. Az első indítás telepít és tesztel, ez pár másodperc. A `Server running on port` sor jelzi, hogy kész.
5. Tegyél elé egy [reverse proxyt](#reverse-proxy).

## Reverse proxy

A proxy adja a HTTPS-t, mert a megosztó oldal csak így működik. A proxynak a **WebSocketet** (`/ws`) is át kell engednie. A videó nem megy át rajta.

<details open>
<summary><b>Caddy</b> (a WebSocketet magától kezeli)</summary>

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

Proxy Host a szerver IP-jére és portjára, **Websockets Support** bekapcsolva, SSL fülön Let's Encrypt cert és **Force SSL**.
</details>

Proxy mögött a TV-re a `https://share.example.com/` címet mentsd el, megosztani pedig a `https://share.example.com/share` címen lehet.

A szerver akkor fogadja el az `X-Forwarded-For` és `X-Forwarded-Proto` headert, ha a kapcsolat privát vagy loopback címről érkezik (`TRUST_PROXY=auto`). Ez nem csak naplózáshoz kell. Ha a proxy és a gépek egy LAN-on vannak, ebből a címből tud a böngésző közvetlen LAN kapcsolatot építeni akkor is, ha az iskolai háló blokkolja az mDNS-t.

## Automatikus deploy

A [`deploy/supervisor.js`](deploy/supervisor.js) minden új commitot magától élesít a `GIT_BRANCH`-ről. Webhookkal azonnal, enélkül `DEPLOY_POLL_SECONDS`-enként nézi meg a branchet.

```
push ─▶ releases/<commit> ─▶ bun install ─▶ bun test ─▶ indítás belső porton ─▶ /health OK ─▶ átváltás
                                   │              │                                  │
                                   └──────────────┴──── hiba esetén a régi release fut tovább
```

- **Átváltás:** a régi release elengedi a publikus portot, az új azonnal megnyitja. Nincs HTTP proxy a release előtt, mert az a WebSocketen is késleltetne. Teszteléskor a böngészők 135 ms alatt csatlakoztak vissza, a P2P videó közben nem szakadt meg.
- **Összeomlás** esetén a supervisor újraindítja az appot.
- Az **utolsó három** release megmarad a `releases/` mappában.
- **Állapot:** `<PUBLIC_URL>/__deploy/status`.

### Webhook (azonnali deploy)

1. Válassz egy hosszú véletlen titkot, írd be a **Deploy Webhook Secret** mezőbe Pelicanben, majd indítsd újra a szervert.
2. GitHubon: **Settings → Webhooks → Add webhook**.
3. **Payload URL:** `<PUBLIC_URL>/__deploy/github`, **Content type:** `application/json`, **Secret:** ugyanaz a titok, **Just the push event**.

### GitHub státusz (opcionális)

Egy fine-grained token csak erre a repóra, **Commit statuses** és **Deployments** jogosultsággal (Read and write), a **GitHub Status Token** mezőbe írva. Ezután minden commit mellett látszik, hogy épül, él vagy elbukott, a repó oldalsávjában pedig megjelenik egy **production** deployment.

### Tudnivalók

- A `deploy/` mappa változását a futó supervisor csak a szerver újraindításakor tölti be. A konzol szól erről.
- Az **Automatic Deploys** `false` értékével a telepített commiton marad a szerver.
- **Visszaállás:** revert és push. Commit nélkül: állítsd le a szervert, írj egy régebbi commitot a `releases/current` fájlba, állítsd az **Automatic Deploys**-t `false`-ra, és indítsd el.

## Minőség és bitrate

A megosztó oldalon beállított **max bitrate csak plafon**. A tényleges érték két dolgon múlik:

| | Mi alapján | Mit állít |
|---|---|---|
| **Tartalom** | Egy mozgásdetektor 64×36-os mintákon méri, mekkora rész változik és milyen gyakran. | **Statikus** (slide, kód): a plafon 35%-a, max 30 fps, éles felbontás. **Közepes** (görgetés): 60%. **Mozgás** (videó): 100%, az fps-t tartja. |
| **Nézőnként a háló** | Csomagvesztés, eldobott kockák, valódi fagyás a néző visszajelzése alapján. | Hiba esetén azonnal −30%, utána 2 s-enként +10%. Nagy visszaesésnél a felbontást is csökkenti. |

Megadható **teljes feltöltési limit** is, ez a nézők között oszlik el. A tartalom felismerése kézzel is felülírható („Szöveg / slide” vagy „Videó / mozgás”).

## Stabilitás

| Mi történik | Mi lesz |
|---|---|
| A szerver újraindul vagy deploy fut | A videó megy tovább. A böngészők egy pillanat alatt visszacsatlakoznak, a TV-k nem kapcsolnak várakozásra. |
| Egy néző kapcsolata megszakad | ICE restart, ha az nem segít, új kapcsolat. A heartbeat 4 s csend után új kapcsolatot kér. |
| 30 s-ig nincs kép, de a szerver elérhető | A TV oldal újratölti magát. |
| A megosztó a böngésző „Megosztás leállítása” gombjára kattint | A TV-k várakozó képernyőt mutatnak, a következő megosztásra maguktól átváltanak. |
| Az iskolai háló blokkolja az mDNS-t | A szerver által látott LAN IP-vel is próbál közvetlen kapcsolatot. |

A nézői oldal régi smart TV böngészőkre is készült: klasszikus script, ES2017 szintaxis.

## Konfiguráció

Pelicanben a **Startup** fülön állítható, máshol környezeti változóval.

| Változó | Alap | |
|---|---|---|
| `SERVER_PORT` / `PORT` | `8080` | publikus HTTP port |
| `PUBLIC_URL` | – | a reverse proxy HTTPS címe |
| `TRUST_PROXY` | `auto` | `X-Forwarded-*` elfogadása (`auto` / `true` / `false`) |
| `HTTPS_PORT` | `8443` | saját HTTPS port proxy nélküli LAN futtatáshoz, `0` = ki (Pelicanben `0`) |
| `TLS_CERT`, `TLS_KEY` | – | saját cert a HTTPS porthoz (különben self-signed a `certs/` mappába) |
| `STUN_URLS` | Google, Cloudflare | vesszővel elválasztva |
| `TURN_URL`, `TURN_USER`, `TURN_PASS` | – | csak ha interneten át szigorú NAT miatt nem jön létre közvetlen kapcsolat |
| `SHARER_GRACE_MS` / `VIEWER_GRACE_MS` | `8000` / `10000` | ennyi ideig vár egy lecsatlakozott kliensre |
| `GIT_BRANCH` | `main` | deploy branch |
| `AUTO_DEPLOY` | `true` | automatikus deploy |
| `DEPLOY_WEBHOOK_SECRET` | – | GitHub webhook titok |
| `DEPLOY_POLL_SECONDS` | `120` | polling gyakorisága, `0` = ki |
| `GITHUB_STATUS_TOKEN` | – | commit státusz és deployment GitHubon |

## Hibaelhárítás

| Tünet | Teendő |
|---|---|
| A „Megosztás indítása” gomb szürke | Nem HTTPS-en vagy. Proxy mögött nézd meg a `PUBLIC_URL`-t, helyben a `:8443` címet. |
| A megosztó oldal „szerver: újracsatlakozás…” állapotban ragad | A proxy nem engedi át a WebSocketet. Nginxben kell az `Upgrade` / `Connection` header. |
| A TV-n nincs kép, a megosztó táblázatában a néző nem `connected` | A két gép nem lát egymásra. Ugyanazon a hálón vannak? Interneten át szükség lehet `TURN_URL`-re. |
| Akad vagy homályos a kép | Nézd meg a megosztó oldalon a **Limit** oszlopot. `cpu` esetén a megosztó gép gyenge, ilyenkor csökkentsd a felbontást vagy az fps-t. `bandwidth` esetén a hálózat szűk. |
| Nem élesedett egy push | A konzolban a `[deploy]` sorok megmondják, melyik lépés bukott el, a régi release fut tovább. |
| Pontos számok a TV-n | Írd a nézői link végére: `?debug` |

Késleltetés mérése: oszd meg a `/clock` oldalt, és fotózd le egyszerre a monitort és a TV-t. A két szám különbsége a teljes késleltetés.

## Fejlesztés

```bash
bun run dev      # szerver figyelt újratöltéssel
bun test         # tesztek
bun run egg      # Pelican egg újragenerálása a pelican/build-egg.ts-ből
```

```
src/          Bun szerver: HTTP, signaling, reverse proxy kezelés, cert
public/       böngésző kód: megosztó (sharer.js, abr.js) és néző (viewer.js)
deploy/       supervisor: automatikus deploy, webhook, GitHub státusz
pelican/      Pelican egg és telepítő szkript
docs/         ábrák
```

A GitHub Actions minden pushnál és pull requestnél lefuttatja a teszteket, és ellenőrzi, hogy az egg naprakész-e a `pelican/build-egg.ts`-hez képest.

## Licenc

[MIT](LICENSE)
