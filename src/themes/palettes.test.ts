import { describe, expect, it } from "vitest";
import baseCss from "../index.css?raw";
import { contrastRatio, parseHex } from "./color";

type Tokens = Record<string, string>;

const LIGHT_SELECTOR = ":root, [data-theme-scope]";
const DARK_SELECTOR = '[data-appearance="dark"]';
const TEXT_TOKENS = ["--fg", "--muted"] as const;
const SURFACE_TOKENS = ["--panel", "--surface", "--elevated"] as const;
const MIN_TEXT_CONTRAST = 4.5;
const RULE = /([^{}]+)\{([^{}]*)\}/g;

/**
 * CSS のうち、セレクタがちょうど `selector` の規則に書かれた変数を、書かれた順に集める（後に書かれた値が勝つ）。
 *
 * @param css CSS の文字列
 * @param selector 集める規則のセレクタ（カンマの後に空白 1 つの形）
 * @returns 変数名と値
 */
function readTokens(css: string, selector: string): Tokens {
  const tokens: Tokens = {};
  for (const [, selectorText = "", body = ""] of css.matchAll(RULE)) {
    const normalized = selectorText
      .split(",")
      .map((part) => part.trim())
      .join(", ");
    if (normalized !== selector) continue;
    for (const declaration of body.split(";")) {
      const colon = declaration.indexOf(":");
      if (colon < 0) continue;
      tokens[declaration.slice(0, colon).trim()] = declaration.slice(colon + 1).trim();
    }
  }
  return tokens;
}

const LIGHT = readTokens(baseCss, LIGHT_SELECTOR);
const PALETTES = { light: LIGHT, dark: { ...LIGHT, ...readTokens(baseCss, DARK_SELECTOR) } };

describe("土台（Simple）の配色", () => {
  it.each(["light", "dark"] as const)(
    "%s の文字は、面に対して 4.5:1 以上のコントラストになる",
    (mode) => {
      const tokens = PALETTES[mode];
      for (const text of TEXT_TOKENS) {
        for (const surface of SURFACE_TOKENS) {
          const fg = parseHex(tokens[text] ?? "");
          const bg = parseHex(tokens[surface] ?? "");
          expect(fg, `${text} は #RRGGBB で書く`).not.toBeNull();
          expect(bg, `${surface} は #RRGGBB で書く`).not.toBeNull();
          expect(contrastRatio(fg!, bg!), `${text} / ${surface}`).toBeGreaterThanOrEqual(
            MIN_TEXT_CONTRAST,
          );
        }
      }
    },
  );
});
