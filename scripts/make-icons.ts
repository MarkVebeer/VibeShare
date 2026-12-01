// Draws the app icons (public/icon-192.png, icon-512.png) without an image library:
// a TV outline with a green "live" dot, anti-aliased with signed distance fields.
// Run: bun scripts/make-icons.ts
import { deflateSync } from "node:zlib";
import { join } from "node:path";

const BG = [13, 15, 18], FG = [232, 235, 240], ACCENT = [79, 209, 139];

// signed distances in unit coordinates (0..1)
const roundRect = (x: number, y: number, cx: number, cy: number, hw: number, hh: number, r: number) => {
  const qx = Math.abs(x - cx) - hw + r, qy = Math.abs(y - cy) - hh + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
};
const segment = (x: number, y: number, ax: number, ay: number, bx: number, by: number) => {
  const px = x - ax, py = y - ay, dx = bx - ax, dy = by - ay;
  const h = Math.max(0, Math.min(1, (px * dx + py * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - dx * h, py - dy * h);
};

function shade(x: number, y: number, px: number): number[] {
  const cover = (d: number) => Math.max(0, Math.min(1, 0.5 - d / px)); // 1 inside, 0 outside, AA edge
  let c = BG;
  const mix = (col: number[], a: number) => (c = c.map((v, i) => v + (col[i] - v) * a));
  const stroke = 0.045;
  mix(FG, cover(Math.abs(roundRect(x, y, 0.5, 0.45, 0.31, 0.21, 0.06)) - stroke / 2)); // screen
  mix(FG, cover(segment(x, y, 0.5, 0.66, 0.5, 0.74) - stroke / 2)); // neck
  mix(FG, cover(segment(x, y, 0.38, 0.76, 0.62, 0.76) - stroke / 2)); // stand
  mix(ACCENT, cover(Math.hypot(x - 0.5, y - 0.45) - 0.085)); // live dot
  return c;
}

function png(size: number): Buffer {
  const ss = 3; // supersampling per axis
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter: none
    for (let x = 0; x < size; x++) {
      const acc = [0, 0, 0];
      for (let sy = 0; sy < ss; sy++)
        for (let sx = 0; sx < ss; sx++) {
          const c = shade((x + (sx + 0.5) / ss) / size, (y + (sy + 0.5) / ss) / size, 1 / size);
          for (let i = 0; i < 3; i++) acc[i] += c[i];
        }
      const o = y * (size * 4 + 1) + 1 + x * 4;
      for (let i = 0; i < 3; i++) raw[o + i] = Math.round(acc[i] / (ss * ss));
      raw[o + 3] = 255;
    }
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const out = join(import.meta.dir, "..", "public");
for (const size of [192, 512]) {
  await Bun.write(join(out, `icon-${size}.png`), png(size));
  console.log(`public/icon-${size}.png`);
}
