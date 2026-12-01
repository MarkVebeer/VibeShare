# VibeShare

Kis késleltetésű, P2P (WebRTC) képernyőmegosztás iskolai táblára / TV-re. A Bun szerver csak signalingot csinál, a videó mindig közvetlenül a megosztó gépről megy minden nézőnek.

- [Helyi futtatás](#helyi-futtatás)
- [Pelican Panel](#pelican-panel)
- [Reverse proxy](#reverse-proxy)
- [Automatikus deploy](#automatikus-deploy)
- [Hogyan lesz gyors és stabil](#hogyan-lesz-gyors-és-stabil)
- [Konfiguráció](#konfiguráció)

## Helyi futtatás

```
bun install
bun start
```

A konzol kiírja a címeket:

- **Nézés (TV):** `http://<szerver-ip>:8080/`. Ezt az egy linket mentsd el a TV böngészőjében.
- **Megosztás:** `https://<szerver-ip>:8443/share` (self-signed cert, első alkalommal „Továbblépés”), vagy a szerver gépen `http://localhost:8080/share`.

A böngésző csak HTTPS-en enged képernyőt megosztani, ezért HTTP-ről a `/share` magától átirányít HTTPS-re. Ha egy másik gép elindít egy megosztást, az azonnal átveszi a képet minden kijelzőn.

## Pelican Panel

A repó tartalmaz egy egget: [`pelican/egg-vibeshare.json`](pelican/egg-vibeshare.json). A `ghcr.io/pelican-eggs/yolks:bun_latest` image-et használja, és `bun deploy/supervisor.js`-sel indul.

1. Az admin felületen **Eggs → Import**, URL-ről:
   ```
   https://raw.githubusercontent.com/MarkVebeer/VibeShare/main/pelican/egg-vibeshare.json
   ```
2. Hozz létre egy szervert ezzel az egg-gel. Egy allocation (port) elég, a port a `SERVER_PORT`-ból jön. 256 MB RAM bőven elég, deploy közben rövid ideig két release fut egymás mellett.
3. A **Startup** fülön állítsd be a **Public URL**-t (pl. `https://share.example.com`), a **Extra HTTPS Port** maradjon `0`.
4. **Install**, majd **Start**. Az első indítás telepíti és teszteli az appot (pár másodperc). Ha a konzolban megjelenik a `Server running on port` sor, kész.
5. Tegyél elé egy reverse proxyt HTTPS-sel, lásd lent.

Utána minden push a `GIT_BRANCH`-re magától élesedik, lásd [Automatikus deploy](#automatikus-deploy).

Az egg az [`pelican/build-egg.ts`](pelican/build-egg.ts)-ből generálódik (`bun run egg`), a telepítő szkript a [`pelican/install.sh`](pelican/install.sh). Ha ezeken változtatsz, generáld újra az egget, majd a panelben frissítsd.

## Reverse proxy

A proxy feladata a HTTPS, mert a megosztó oldal csak secure contextben működik. A proxynak a **WebSocketet** (`/ws`) is át kell engednie. A videó nem megy át rajta, csak a signaling, ezért nem kell neki sávszélesség.

A szerver a `X-Forwarded-For` / `X-Forwarded-Proto` headereket akkor fogadja el, ha a kapcsolat privát vagy loopback címről jön (`TRUST_PROXY=auto`). A kliens IP-je azért fontos, mert ha a proxy és a gépek egy LAN-on vannak, ebből a címből tud a böngésző közvetlen LAN kapcsolatot építeni akkor is, ha a hálózat blokkolja az mDNS-t.

**Caddy** (a WebSocketet magától kezeli):

```
share.example.com {
    reverse_proxy 10.0.0.5:8080
}
```

**nginx:**

```nginx
server {
    listen 443 ssl http2;
    server_name share.example.com;
    # ssl_certificate ... ;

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

Nginx Proxy Managerben elég bekapcsolni a **Websockets Support** kapcsolót.

Proxy mögött a TV-n a `https://share.example.com/` címet mentsd el, a megosztás pedig a `https://share.example.com/share` címen indul.

## Automatikus deploy

A [`deploy/supervisor.js`](deploy/supervisor.js) az F1-Calendar supervisorának mintájára dolgozik. Amikor új commit érkezik a `GIT_BRANCH`-re (webhook, vagy tartalékként `DEPLOY_POLL_SECONDS`-enként polling):

1. kicsomagolja a `releases/<commit>` mappába, `bun install --production --frozen-lockfile`, `bun test`;
2. elindítja egy belső porton, és megvárja, hogy a `/health`, `/` és `/config` válaszoljon;
3. a régi release elengedi a publikus portot, az új azonnal megnyitja.

Ha bármelyik lépés elbukik, a régi release fut tovább, a konzolban pedig ez jelenik meg: `[deploy] deploy of <commit> failed: ... <régi> stays live`. Ha az app összeomlik, a supervisor újraindítja. Az utolsó három release megmarad.

Az F1-Calendarral szemben itt **nincs HTTP proxy** a release előtt: a WebSocketet is proxyzni kellene, és minden plusz hop késleltetés. Az átváltáskor a signaling egy pillanatra megszakad. Teszteléskor a böngészők 135 ms alatt csatlakoztak vissza, a P2P videó közben zavartalanul megy tovább. Az újraindult szerver a türelmi idő (`SHARER_GRACE_MS`) alatt nem mondja a TV-knek, hogy nincs adás, amíg a megosztó vissza nem veszi a slotot.

### Webhook (azonnali deploy)

1. Válassz egy hosszú véletlen titkot, írd be a **Deploy Webhook Secret** mezőbe Pelicanben, majd indítsd újra a szervert.
2. GitHubon: **Settings → Webhooks → Add webhook**.
3. **Payload URL:** `<PUBLIC_URL>/__deploy/github`, **Content type:** `application/json`, **Secret:** ugyanaz, **Just the push event**.

A deploy állapota: `<PUBLIC_URL>/__deploy/status`.

### GitHub státusz

Hozz létre egy fine-grained tokent csak erre a repóra, **Commit statuses** és **Deployments** jogosultsággal (Read and write). Írd be a **GitHub Status Token** mezőbe. Ezután minden commit mellett megjelenik a deploy állapota, és egy **production** deployment a repó oldalsávjában.

### Tudnivalók

- A `deploy/` mappa változását az app megkapja, de a futó supervisor csak a szerver újraindításakor tölti be az új kódját. A konzol szól erről.
- A **Automatic Deploys** `false` értékkel a telepített commiton marad.
- Visszaállás: revert és push. Commit nélkül: állítsd le a szervert, írj egy régebbi commitot a `releases/current` fájlba, állítsd az **Automatic Deploys**-t `false`-ra, és indítsd el.

## Hogyan lesz gyors és stabil

- Csillag topológia: nézőnként egy közvetlen `RTCPeerConnection`, nincs relay.
- H264 előre (hardveres kódolás/dekódolás), `jitterBufferTarget = 0` a nézőn, gyors indulási bitrate.
- **Adaptív bitrate:** a beállított max csak plafon. Egy mozgásdetektor osztályozza a tartalmat (statikus, közepes, mozgás), és ehhez igazítja a bitrate-et, az fps-t és a `contentHint`-et. Minden nézőnek külön AIMD szabályozója van, ami veszteség, eldobott kocka vagy valódi fagyás esetén lejjebb vesz, szükség esetén felbontást is csökkent. Opcionálisan megadható teljes feltöltési limit.
- Önjavítás: WS auto-reconnect, P2P heartbeat datachannel-en, ICE restart, újra-offer kérés, végső esetben a TV oldal újratölti magát. Szerver újraindítás vagy deploy alatt a P2P kapcsolatok élnek tovább.
- mDNS fix: ha az iskolai háló blokkolja a multicastot, a szerver által látott LAN IP-vel is próbál direkt kapcsolatot.
- `?debug` a nézői URL végén élő statisztikát mutat. A `/clock` oldal latency mérő óra.

## Konfiguráció

| Változó | Alap | |
|---|---|---|
| `SERVER_PORT` / `PORT` | 8080 | publikus HTTP port (Pelicanben az allocation) |
| `PUBLIC_URL` | – | a reverse proxy HTTPS címe, pl. `https://share.example.com` |
| `TRUST_PROXY` | `auto` | `X-Forwarded-*` elfogadása: `auto` / `true` / `false` |
| `HTTPS_PORT` | 8443 | saját HTTPS port proxy nélküli LAN futtatáshoz, `0` = ki (Pelicanben `0`) |
| `TLS_CERT`, `TLS_KEY` | – | saját cert a HTTPS porthoz (különben self-signed a `certs/` mappába) |
| `STUN_URLS` | Google + Cloudflare | vesszővel elválasztva |
| `TURN_URL`, `TURN_USER`, `TURN_PASS` | – | csak ha interneten át szigorú NAT miatt nem jön létre P2P |
| `SHARER_GRACE_MS` / `VIEWER_GRACE_MS` | 8000 / 10000 | ennyi ideig várunk egy lecsatlakozott kliensre |
| `GIT_BRANCH` | `main` | deploy branch |
| `AUTO_DEPLOY` | `true` | automatikus deploy |
| `DEPLOY_WEBHOOK_SECRET` | – | GitHub webhook titok |
| `DEPLOY_POLL_SECONDS` | 120 | polling gyakoriság, `0` = ki |
| `GITHUB_STATUS_TOKEN` | – | commit státusz és deployment GitHubon |

```
bun test        # tesztek
bun run egg     # Pelican egg újragenerálása
```
