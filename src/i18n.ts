// UI translations. Pages are rendered server-side ({{key}} tokens), and the same dictionary is
// injected into the page as window.VS_I18N for strings that scripts build at runtime (VS.t).
// To add a language: add it to LANGS, copy the `en` block, translate, and add it to the Pelican egg.

export const LANGS = ["en", "hu"] as const;
export type Lang = (typeof LANGS)[number];

export const isLang = (v: unknown): v is Lang => typeof v === "string" && (LANGS as readonly string[]).includes(v);

const en = {
  // viewer (TV)
  "viewer.title": "VibeShare",
  "viewer.waiting": "Waiting for a share…",
  "viewer.startAt": "Start sharing at:",
  "viewer.sound": "🔊 Turn on sound (OK)",
  "viewer.fullscreenHint": "Press any button for full screen",

  // share page
  "share.title": "VibeShare – Share",
  "share.server": "server…",
  "share.clockLink": "latency test clock",
  "share.panel": "Share",
  "share.start": "Start sharing",
  "share.switch": "Switch source",
  "share.stop": "Stop",
  "share.viewerLink": "Viewer link (save this on the TV)",
  "share.copy": "Copy",
  "share.takeoverHint": "If someone else starts sharing, they take over the picture on every display immediately.",
  "share.quality": "Quality",
  "share.res": "Resolution",
  "share.fps": "Frame rate",
  "share.maxBitrate": "Max bitrate",
  "share.budget": "Upload limit",
  "share.content": "Content",
  "share.codec": "Codec",
  "share.transport": "Transport",
  "share.audio": "System audio",
  "share.bitrateHint": "Max bitrate is only a ceiling: the actual bitrate follows the content's motion and each viewer's network separately.",
  "share.viewers": "Viewers",
  "col.id": "ID",
  "col.state": "State",
  "col.mode": "Mode",
  "col.path": "Path",
  "col.bitrate": "Bitrate / target",
  "col.res": "Resolution",
  "col.fps": "FPS",
  "col.rtt": "RTT",
  "col.loss": "Loss",
  "col.vcap": "Network factor",
  "col.limit": "Limit",
  "col.viewerSide": "Viewer side",

  // share page, built at runtime
  "ws.ok": "server: OK",
  "ws.reconnecting": "server: reconnecting…",
  "status.replaced": "Another computer took over the share.",
  "status.aborted": "Sharing cancelled: {msg}",
  "status.ended": "Sharing ended.",
  "status.running": "Sharing is live.",
  "status.stopped": "Sharing stopped.",
  "status.audioNext": "The audio setting applies to the next source you pick (Switch source).",
  "status.needHttps": "Sharing needs HTTPS (or localhost). Open the https:// address.",
  "chip.ceiling": "ceiling {v}",
  "chip.content": "content: {v}",
  "chip.viewers": "{n} viewers",
  "chip.encoders": "{n} encoder for {v} viewers",
  "table.empty": "No viewers connected.",
  "opt.resNative": "Monitor native ({w}×{h})",
  "opt.fpsNative": "Monitor ({hz} Hz)",
  "opt.bitrateAuto": "Auto (by resolution)",
  "opt.budgetNone": "No limit",
  "opt.budgetTotal": "{m} Mbps total",
  "opt.contentAuto": "Auto (content-aware)",
  "opt.contentText": "Text / slides",
  "opt.contentVideo": "Video / motion",
  "opt.transportAuto": "Auto (one encode for all)",
  "opt.transportRtc": "WebRTC (one encode per viewer)",
  "content.static": "static",
  "content.medium": "medium",
  "content.high": "motion",
  "content.text": "text (manual)",
  "content.video": "video (manual)",

  // login
  "login.title": "VibeShare – Sign in",
  "login.username": "Username",
  "login.password": "Password",
  "login.submit": "Sign in",
  "login.error": "Wrong username or password.",
  "login.locked": "Too many attempts. Try again in a few minutes.",
  "share.logout": "Log out",

  // device probe (/probe)
  "probe.title": "VibeShare – Device check",
  "probe.heading": "Device check",
  "probe.intro": "Open this page on each TV and on the teacher's computer. It shows whether the device can use the one-encode mode (the teacher's PC encodes once, every display decodes the same stream) or will use classic WebRTC. Results from every device are listed at the bottom.",
  "probe.asViewer": "As a display (watching)",
  "probe.asSharer": "As the teacher's PC (sharing)",
  "probe.running": "Checking…",
  "probe.decode": "Decode 1080p",
  "probe.encode": "Encode 1080p",
  "probe.bench": "Speed test",
  "probe.results": "Reports from all devices",
  "probe.when": "Time",
  "probe.device": "Device",
  "probe.hw": "hardware",
  "probe.sw": "software",
  "probe.no": "no",
  "probe.viewYes": "Can watch in one-encode mode: {codecs}",
  "probe.viewNo": "Will watch with classic WebRTC (this browser can't decode with WebCodecs).",
  "probe.shareYes": "Can share in one-encode mode: {codecs}",
  "probe.shareNo": "Can't encode with WebCodecs: sharing from here uses one encode per viewer.",
  "probe.benchResult": "{codec} 1080p: encodes up to {enc} fps, decodes {dec} fps ({ms} ms per frame).",
  "probe.benchSkip": "Speed test skipped: this device can't both encode and decode the same codec.",
  "probe.none": "No reports yet.",

  // latency clock
  "clock.title": "VibeShare – latency clock",
  "clock.hint": "Share this window and take one photo of this screen and the TV together. The difference between the two numbers is the end-to-end latency.",
};

export type Key = keyof typeof en;

const hu: Record<Key, string> = {
  "viewer.title": "VibeShare",
  "viewer.waiting": "Várakozás megosztásra…",
  "viewer.startAt": "Megosztás indítása:",
  "viewer.sound": "🔊 Hang bekapcsolása (OK)",
  "viewer.fullscreenHint": "Teljes képernyő: nyomj meg egy gombot",

  "share.title": "VibeShare – Megosztás",
  "share.server": "szerver…",
  "share.clockLink": "latency teszt óra",
  "share.panel": "Megosztás",
  "share.start": "Megosztás indítása",
  "share.switch": "Forrás cseréje",
  "share.stop": "Leállítás",
  "share.viewerLink": "Nézői link (ezt mentsd el a TV-n)",
  "share.copy": "Másolás",
  "share.takeoverHint": "Ha valaki más elindít egy megosztást, az azonnal átveszi a képet minden kijelzőn.",
  "share.quality": "Minőség",
  "share.res": "Felbontás",
  "share.fps": "Képkocka",
  "share.maxBitrate": "Max bitrate",
  "share.budget": "Feltöltési limit",
  "share.content": "Tartalom",
  "share.codec": "Codec",
  "share.transport": "Átvitel",
  "share.audio": "Rendszerhang",
  "share.bitrateHint": "A max bitrate csak plafon: a tényleges bitrate a tartalom mozgása és minden néző hálózata szerint külön-külön skálázódik.",
  "share.viewers": "Nézők",
  "col.id": "ID",
  "col.state": "Állapot",
  "col.mode": "Mód",
  "col.path": "Út",
  "col.bitrate": "Bitrate / cél",
  "col.res": "Felbontás",
  "col.fps": "FPS",
  "col.rtt": "RTT",
  "col.loss": "Veszteség",
  "col.vcap": "Háló-szorzó",
  "col.limit": "Limit",
  "col.viewerSide": "Néző oldal",

  "ws.ok": "szerver: OK",
  "ws.reconnecting": "szerver: újracsatlakozás…",
  "status.replaced": "Egy másik gép átvette a megosztást.",
  "status.aborted": "Megosztás megszakítva: {msg}",
  "status.ended": "A megosztás leállt.",
  "status.running": "Megosztás fut.",
  "status.stopped": "Megosztás leállítva.",
  "status.audioNext": "A hang beállítás a következő forrásválasztásnál érvényes (Forrás cseréje).",
  "status.needHttps": "A megosztáshoz HTTPS kell (vagy localhost). Nyisd meg a https:// címet.",
  "chip.ceiling": "plafon {v}",
  "chip.content": "tartalom: {v}",
  "chip.viewers": "{n} néző",
  "chip.encoders": "{n} kódoló {v} nézőnek",
  "table.empty": "Nincs csatlakozott néző.",
  "opt.resNative": "Monitor natív ({w}×{h})",
  "opt.fpsNative": "Monitor ({hz} Hz)",
  "opt.bitrateAuto": "Auto (felbontás szerint)",
  "opt.budgetNone": "Nincs limit",
  "opt.budgetTotal": "{m} Mbps összesen",
  "opt.contentAuto": "Auto (tartalomfüggő)",
  "opt.contentText": "Szöveg / slide",
  "opt.contentVideo": "Videó / mozgás",
  "opt.transportAuto": "Auto (egy kódolás mindenkinek)",
  "opt.transportRtc": "WebRTC (nézőnként külön kódolás)",
  "content.static": "statikus",
  "content.medium": "közepes",
  "content.high": "mozgás",
  "content.text": "szöveg (kézi)",
  "content.video": "videó (kézi)",

  "login.title": "VibeShare – Bejelentkezés",
  "login.username": "Felhasználónév",
  "login.password": "Jelszó",
  "login.submit": "Belépés",
  "login.error": "Hibás felhasználónév vagy jelszó.",
  "login.locked": "Túl sok próbálkozás. Próbáld újra pár perc múlva.",
  "share.logout": "Kijelentkezés",

  "probe.title": "VibeShare – Eszköz ellenőrzés",
  "probe.heading": "Eszköz ellenőrzés",
  "probe.intro": "Nyisd meg ezt az oldalt minden TV-n és a tanári gépen. Megmutatja, hogy az eszköz tudja-e az egy kódolásos módot (a tanári gép egyszer kódol, minden kijelző ugyanazt dekódolja), vagy a klasszikus WebRTC-t fogja használni. Az összes eszköz eredménye lent látszik.",
  "probe.asViewer": "Kijelzőként (nézés)",
  "probe.asSharer": "Tanári gépként (megosztás)",
  "probe.running": "Ellenőrzés…",
  "probe.decode": "1080p dekódolás",
  "probe.encode": "1080p kódolás",
  "probe.bench": "Sebességteszt",
  "probe.results": "Az összes eszköz eredménye",
  "probe.when": "Idő",
  "probe.device": "Eszköz",
  "probe.hw": "hardveres",
  "probe.sw": "szoftveres",
  "probe.no": "nem",
  "probe.viewYes": "Egy kódolásos módban tud nézni: {codecs}",
  "probe.viewNo": "Klasszikus WebRTC-vel fog nézni (ez a böngésző nem tud WebCodecs-szel dekódolni).",
  "probe.shareYes": "Egy kódolásos módban tud megosztani: {codecs}",
  "probe.shareNo": "Nem tud WebCodecs-szel kódolni: innen nézőnként külön kódolással megy a megosztás.",
  "probe.benchResult": "{codec} 1080p: kódolás legfeljebb {enc} fps, dekódolás {dec} fps ({ms} ms képkockánként).",
  "probe.benchSkip": "A sebességteszt kimaradt: ez az eszköz nem tudja ugyanazt a codecet kódolni és dekódolni.",
  "probe.none": "Még nincs eredmény.",

  "clock.title": "VibeShare – latency óra",
  "clock.hint": "Oszd meg ezt az ablakot, és fotózd le egyszerre ezt a képernyőt és a TV-t. A két szám különbsége a teljes késleltetés.",
};

export const messages: Record<Lang, Record<Key, string>> = { en, hu };

export function t(lang: Lang, key: string, vars: Record<string, string | number> = {}): string {
  const s = (messages[lang] as Record<string, string>)[key] ?? (messages.en as Record<string, string>)[key] ?? key;
  return s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/**
 * Fills {{key}} tokens ({{lang}} is the language code) and injects the dictionary for
 * runtime strings before </head>.
 */
export function renderPage(html: string, lang: Lang): string {
  const filled = html.replace(/\{\{([\w.]+)\}\}/g, (_, key: string) => (key === "lang" ? lang : escapeHtml(t(lang, key))));
  const dict = JSON.stringify(messages[lang]).replace(/</g, "\\u003c");
  return filled.replace("</head>", `<script>window.VS_LANG=${JSON.stringify(lang)};window.VS_I18N=${dict};</script>\n</head>`);
}
