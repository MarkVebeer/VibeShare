import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { LANGS, messages, renderPage, t } from "./i18n";

const PUBLIC = join(import.meta.dir, "..", "public");
const files = (ext: string) => readdirSync(PUBLIC).filter((f) => f.endsWith(ext)).map((f) => [f, readFileSync(join(PUBLIC, f), "utf8")] as const);
const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe("i18n", () => {
  test("every language has the same keys and placeholders as English", () => {
    const enKeys = Object.keys(messages.en).sort();
    for (const lang of LANGS) {
      expect(Object.keys(messages[lang]).sort()).toEqual(enKeys);
      for (const key of enKeys) {
        expect([lang, key, placeholders((messages[lang] as any)[key])]).toEqual([lang, key, placeholders((messages.en as any)[key])]);
      }
    }
  });

  test("every {{key}} in the pages exists", () => {
    for (const [file, html] of files(".html")) {
      for (const [, key] of html.matchAll(/\{\{([\w.]+)\}\}/g)) {
        if (key === "lang") continue;
        expect([file, key in messages.en]).toEqual([file, true]);
      }
    }
  });

  test('every VS.t("key") in the scripts exists', () => {
    for (const [file, js] of files(".js")) {
      for (const [, key] of js.matchAll(/\bt\(\s*"([\w.]+)"/g)) {
        expect([file, key, key in messages.en]).toEqual([file, key, true]);
      }
    }
  });

  test("rendered pages have no leftover tokens and carry the dictionary", () => {
    for (const lang of LANGS) {
      for (const [file, html] of files(".html")) {
        const out = renderPage(html, lang);
        expect([file, lang, out.includes("{{")]).toEqual([file, lang, false]);
        expect(out).toContain(`window.VS_LANG="${lang}"`);
      }
    }
  });

  test("t() fills placeholders and falls back to English", () => {
    expect(t("en", "chip.viewers", { n: 3 })).toBe("3 viewers");
    expect(t("hu", "chip.viewers", { n: 3 })).toBe("3 néző");
    expect(t("hu", "no.such.key")).toBe("no.such.key");
  });
});
