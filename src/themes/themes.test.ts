import { describe, expect, it } from "vitest";
import { contrastRatio, parseHex, type Rgb } from "./color";
import {
  COLOR_PRESETS,
  CUSTOM_THEME_ID,
  DEFAULT_THEME_ID,
  HIGH_CONTRAST_THEME_ID,
  accentColors,
  isDark,
  normalizeThemeSpec,
  themeLabel,
  windowThemeOf,
  type ThemeSpec,
} from "./themes";

const SPECS: ThemeSpec[] = [
  ...COLOR_PRESETS.map((preset) => ({ themeId: preset.id })),
  { themeId: CUSTOM_THEME_ID, themeColor: "#FFFF00" },
  { themeId: CUSTOM_THEME_ID, themeColor: "#000080" },
  { themeId: CUSTOM_THEME_ID, themeColor: "#808080" },
];

const SURFACES: { dark: boolean; surface: Rgb | undefined }[] = [
  { dark: false, surface: undefined },
  { dark: true, surface: undefined },
  { dark: false, surface: { r: 238, g: 238, b: 241 } },
  { dark: true, surface: { r: 22, g: 26, b: 33 } },
  { dark: false, surface: { r: 128, g: 128, b: 128 } },
];

describe("themes", () => {
  it("強調色の上の文字と、渡した面の上の文字用の強調色は 4.5:1 以上のコントラストになる", () => {
    for (const spec of SPECS) {
      for (const { dark, surface } of SURFACES) {
        const colors = accentColors(spec, dark, surface);
        const label = `${spec.themeId}${spec.themeColor ?? ""} dark=${dark}`;
        expect(
          contrastRatio(parseHex(colors.accent)!, parseHex(colors.accentFg)!),
          `${label} accent/accent-fg`,
        ).toBeGreaterThanOrEqual(4.5);
        const against = surface ?? (dark ? { r: 30, g: 30, b: 30 } : { r: 255, g: 255, b: 255 });
        expect(
          contrastRatio(parseHex(colors.accentText)!, against),
          `${label} accent-text`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("ハイコントラストの強調色は固定の値にする", () => {
    expect(accentColors({ themeId: HIGH_CONTRAST_THEME_ID }, false)).toEqual({
      accent: "#FFD400",
      accentFg: "#000000",
      accentText: "#FFD400",
    });
  });

  it("強調色は明暗ごとのプリセットの色を使い、面には依存しない", () => {
    expect(accentColors({ themeId: "green" }, false).accent).toBe("#1E7F3C");
    const onDark = accentColors({ themeId: "blue" }, true, { r: 22, g: 26, b: 33 });
    expect(onDark.accent).toBe(accentColors({ themeId: "blue" }, true).accent);
  });

  it("明暗は指定に従い、OS に合わせるときだけ OS の設定を見る。見た目が固定していればそれに従う", () => {
    expect(isDark({ themeId: "blue", appearance: "light" }, true)).toBe(false);
    expect(isDark({ themeId: "blue", appearance: "system" }, true)).toBe(true);
    expect(isDark({ themeId: "blue" }, false)).toBe(false);
    expect(isDark({ themeId: "blue", appearance: "light" }, false, "dark")).toBe(true);
    expect(isDark({ themeId: "blue", appearance: "dark" }, true, "light")).toBe(false);
    expect(isDark({ themeId: HIGH_CONTRAST_THEME_ID }, false, "light")).toBe(true);
    expect(windowThemeOf({ themeId: "blue", appearance: "dark" })).toBe("dark");
    expect(windowThemeOf({ themeId: "blue" })).toBeNull();
    expect(windowThemeOf({ themeId: "blue" }, "dark")).toBe("dark");
    expect(windowThemeOf({ themeId: HIGH_CONTRAST_THEME_ID }, "light")).toBe("dark");
  });

  it("古いテーマ ID は色と明暗に読み替え、明暗の指定があればそちらを優先する", () => {
    expect(normalizeThemeSpec({ themeId: "production" })).toEqual({
      themeId: "red",
      themeColor: null,
      appearance: "light",
    });
    expect(normalizeThemeSpec({ themeId: "midnight" })).toEqual({
      themeId: "blue",
      themeColor: null,
      appearance: "dark",
    });
    expect(normalizeThemeSpec({ themeId: "staging", appearance: "dark" }).appearance).toBe("dark");
    expect(normalizeThemeSpec({ themeId: "development" }).themeId).toBe("green");
    expect(normalizeThemeSpec({ themeId: "light" }).themeId).toBe("blue");
  });

  it("未知の ID と形の違う任意の色は既定の色にし、任意の色は大文字にそろえる", () => {
    expect(normalizeThemeSpec({ themeId: "unknown" }).themeId).toBe(DEFAULT_THEME_ID);
    expect(normalizeThemeSpec({ themeId: CUSTOM_THEME_ID, themeColor: "red" }).themeId).toBe(
      DEFAULT_THEME_ID,
    );
    expect(normalizeThemeSpec({ themeId: CUSTOM_THEME_ID })).toMatchObject({
      themeId: DEFAULT_THEME_ID,
      themeColor: null,
    });
    expect(normalizeThemeSpec({ themeId: CUSTOM_THEME_ID, themeColor: "#7c4dff" })).toEqual({
      themeId: CUSTOM_THEME_ID,
      themeColor: "#7C4DFF",
      appearance: "system",
    });
    expect(normalizeThemeSpec({ themeId: "red", themeColor: "#000000" }).themeColor).toBeNull();
  });

  it("名前を作れる", () => {
    expect(themeLabel({ themeId: "red" })).toBe("レッド");
    expect(themeLabel({ themeId: "production" })).toBe("レッド・ライト");
    expect(themeLabel({ themeId: CUSTOM_THEME_ID, themeColor: "#7c4dff" })).toBe(
      "任意の色 #7C4DFF",
    );
    expect(themeLabel({ themeId: HIGH_CONTRAST_THEME_ID })).toBe("ハイコントラスト");
  });
});
