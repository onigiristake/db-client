import { describe, expect, it } from "vitest";
import {
  BLACK,
  WHITE,
  contrastRatio,
  ensureContrast,
  mix,
  parseCssColor,
  parseHex,
  rgba,
  toHex,
} from "./color";

describe("color", () => {
  it("#RRGGBB だけを読み、大文字の 16 進に戻せる", () => {
    expect(parseHex("#0a64d8")).toEqual({ r: 10, g: 100, b: 216 });
    expect(parseHex(" #FFFFFF ")).toEqual(WHITE);
    for (const invalid of ["", "#FFF", "0A64D8", "#0A64D8FF", "#GG0000", "red"]) {
      expect(parseHex(invalid), invalid).toBeNull();
    }
    expect(toHex({ r: 10, g: 100, b: 216 })).toBe("#0A64D8");
    expect(toHex({ r: -5, g: 300, b: 127.6 })).toBe("#00FF80");
  });

  it("色を混ぜ、透明度付きの文字列にできる", () => {
    expect(mix(BLACK, WHITE, 0)).toEqual(BLACK);
    expect(mix(BLACK, WHITE, 1)).toEqual(WHITE);
    expect(toHex(mix(BLACK, WHITE, 0.5))).toBe("#808080");
    expect(mix(BLACK, WHITE, 2)).toEqual(WHITE);
    expect(rgba({ r: 10.4, g: 100, b: 216 }, 0.5)).toBe("rgba(10, 100, 216, 0.5)");
  });

  it("コントラスト比は WCAG の値になり、順番によらない", () => {
    expect(contrastRatio(WHITE, BLACK)).toBeCloseTo(21, 5);
    expect(contrastRatio(WHITE, WHITE)).toBeCloseTo(1, 5);
    const blue = parseHex("#0A64D8")!;
    expect(contrastRatio(blue, WHITE)).toBeCloseTo(contrastRatio(WHITE, blue), 10);
  });

  it("コントラストが足りない色は、足りるまで寄せる", () => {
    const yellow = parseHex("#FFFF00")!;
    const adjusted = ensureContrast(yellow, WHITE, 4.5, BLACK);
    expect(contrastRatio(adjusted, WHITE)).toBeGreaterThanOrEqual(4.5);
    const blue = parseHex("#0A64D8")!;
    expect(ensureContrast(blue, WHITE, 4.5, BLACK)).toEqual(blue);
    expect(ensureContrast(WHITE, WHITE, 4.5, WHITE)).toEqual(WHITE);
  });

  it("ブラウザが返す色の文字列（16 進・rgb・rgba・color(srgb …)）を読み、読めない形は null にする", () => {
    expect(parseCssColor("#1E1E1E")).toEqual({ r: 30, g: 30, b: 30 });
    expect(parseCssColor("rgb(255, 255, 255)")).toEqual({ r: 255, g: 255, b: 255 });
    expect(parseCssColor("rgba(20, 21, 26, 0.42)")).toEqual({ r: 20, g: 21, b: 26 });
    expect(parseCssColor("rgb(10 20 30 / 50%)")).toEqual({ r: 10, g: 20, b: 30 });
    expect(parseCssColor("color(srgb 1 0.5 0)")).toEqual({ r: 255, g: 127.5, b: 0 });
    expect(parseCssColor("color(srgb 0 0 0 / 0.5)")).toEqual({ r: 0, g: 0, b: 0 });
    expect(parseCssColor("transparent")).toBeNull();
    expect(parseCssColor("")).toBeNull();
  });
});
