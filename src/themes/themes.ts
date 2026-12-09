import {
  BLACK,
  WHITE,
  contrastRatio,
  ensureContrast,
  luminance,
  parseCssColor,
  parseHex,
  toHex,
  type Rgb,
} from "./color";

export const TOKEN_NAMES = [
  "window",
  "glass",
  "tint",
  "glass-strong",
  "glass-edge",
  "glass-highlight",
  "glass-shadow",
  "overlay-shadow",
  "glass-filter",
  "surface",
  "bg",
  "panel",
  "elevated",
  "fg",
  "muted",
  "border",
  "accent",
  "accent-fg",
  "accent-soft",
  "accent-text",
  "accent-glow",
  "danger",
  "danger-fg",
  "success",
  "warning",
  "selection",
  "row-alt",
  "row-hover",
  "edited",
  "added",
  "deleted",
  "syn-keyword",
  "syn-string",
  "syn-number",
  "syn-comment",
  "syn-operator",
  "caret",
] as const;

export type TokenName = (typeof TOKEN_NAMES)[number];

export type Appearance = "system" | "light" | "dark";

export type FixedAppearance = "light" | "dark";

export interface ThemeSpec {
  themeId: string;
  themeColor?: string | null;
  appearance?: Appearance | null;
}

export interface NormalizedThemeSpec {
  themeId: string;
  themeColor: string | null;
  appearance: Appearance;
}

export interface ColorPreset {
  id: string;
  label: string;
  light: string;
  dark: string;
}

export interface SkinTraits {
  appearance: FixedAppearance | null;
  translucency: boolean;
}

export interface ThemeEnvironment {
  systemDark: boolean;
  translucencyAvailable: boolean;
}

export interface AppliedTheme {
  windowTheme: FixedAppearance | null;
  traits: SkinTraits;
}

export const DEFAULT_THEME_ID = "blue";
export const CUSTOM_THEME_ID = "custom";
export const HIGH_CONTRAST_THEME_ID = "high-contrast";
export const DEFAULT_CUSTOM_COLOR = "#7C4DFF";

export const COLOR_PRESETS: readonly ColorPreset[] = [
  { id: "blue", label: "ブルー", light: "#0A64D8", dark: "#4DA3FF" },
  { id: "red", label: "レッド", light: "#D92D20", dark: "#FF6961" },
  { id: "amber", label: "アンバー", light: "#B35400", dark: "#FFB340" },
  { id: "green", label: "グリーン", light: "#1E7F3C", dark: "#30D158" },
  { id: "purple", label: "パープル", light: "#7C4DFF", dark: "#B39DFF" },
  { id: "graphite", label: "グラファイト", light: "#5B6170", dark: "#A3A9B6" },
];

export const APPEARANCE_OPTIONS: readonly { id: Appearance; label: string }[] = [
  { id: "system", label: "OS に合わせる" },
  { id: "light", label: "ライト" },
  { id: "dark", label: "ダーク" },
];

const LEGACY_THEMES: Record<string, { themeId: string; appearance: Appearance }> = {
  light: { themeId: "blue", appearance: "light" },
  dark: { themeId: "blue", appearance: "dark" },
  production: { themeId: "red", appearance: "light" },
  staging: { themeId: "amber", appearance: "light" },
  development: { themeId: "green", appearance: "light" },
  midnight: { themeId: "blue", appearance: "dark" },
};

const MIN_TEXT_CONTRAST = 4.5;
const ACCENT_FG_LIGHT_LUMINANCE = 0.5;
const INK: Rgb = { r: 17, g: 19, b: 24 };
const FALLBACK_SURFACE: Record<FixedAppearance, Rgb> = {
  light: WHITE,
  dark: { r: 30, g: 30, b: 30 },
};
const APPEARANCE_PROPERTY = "--theme-appearance";
const TRANSLUCENCY_PROPERTY = "--theme-translucency";
const TRANSLUCENCY_SUPPORTED = "supported";
const CONTRAST_SURFACE_COLOR = "var(--theme-contrast-surface, var(--surface))";
const TRANSLUCENT_ATTRIBUTE = "data-translucent";

const HIGH_CONTRAST_TOKENS: Record<TokenName, string> = {
  window: "#000000",
  glass: "#0A0A0A",
  tint: "#0A0A0A",
  "glass-strong": "#1A1A1A",
  "glass-edge": "#FFFFFF",
  "glass-highlight": "transparent",
  "glass-shadow": "0 0 0 transparent",
  "overlay-shadow": "0 0 0 transparent",
  "glass-filter": "none",
  surface: "#000000",
  bg: "transparent",
  panel: "#111111",
  elevated: "#111111",
  fg: "#FFFFFF",
  muted: "#D0D0D0",
  border: "#FFFFFF",
  accent: "#FFD400",
  "accent-fg": "#000000",
  "accent-soft": "#333000",
  "accent-text": "#FFD400",
  "accent-glow": "transparent",
  danger: "#FF5C5C",
  "danger-fg": "#000000",
  success: "#00FF7F",
  warning: "#FFD400",
  selection: "#0050FF",
  "row-alt": "#0D0D0D",
  "row-hover": "#1A1A1A",
  edited: "#5C4B00",
  added: "#004D26",
  deleted: "#5C0000",
  "syn-keyword": "#FFD400",
  "syn-string": "#00FF7F",
  "syn-number": "#00E5FF",
  "syn-comment": "#BDBDBD",
  "syn-operator": "#FFFFFF",
  caret: "#FFD400",
};

/**
 * 色のプリセットを ID で探す。
 *
 * @param id プリセット ID
 * @returns プリセット。見つからなければ undefined
 */
function findPreset(id: string): ColorPreset | undefined {
  return COLOR_PRESETS.find((preset) => preset.id === id);
}

/**
 * 接続定義のテーマの指定を、今の形（色の ID・任意の色・明暗）にそろえる。
 * 古いテーマ ID は色と明暗に読み替え、未知の ID や形の違う任意の色は既定の色にする。
 *
 * @param spec テーマの指定
 * @returns そろえたテーマの指定
 */
export function normalizeThemeSpec(spec: ThemeSpec): NormalizedThemeSpec {
  const legacy = LEGACY_THEMES[spec.themeId];
  const appearance = spec.appearance ?? legacy?.appearance ?? "system";
  if (legacy) return { themeId: legacy.themeId, themeColor: null, appearance };
  if (spec.themeId === CUSTOM_THEME_ID && spec.themeColor && parseHex(spec.themeColor)) {
    return { themeId: CUSTOM_THEME_ID, themeColor: spec.themeColor.toUpperCase(), appearance };
  }
  if (spec.themeId === HIGH_CONTRAST_THEME_ID || findPreset(spec.themeId)) {
    return { themeId: spec.themeId, themeColor: null, appearance };
  }
  return { themeId: DEFAULT_THEME_ID, themeColor: null, appearance };
}

/**
 * テーマを暗い配色で描くかを返す。ハイコントラストは常に暗い配色にし、見た目が明暗を固定していればそれに従う。
 *
 * @param spec テーマの指定
 * @param systemDark OS が暗い配色か
 * @param fixed 見た目が固定している明暗（固定していなければ null）
 * @returns 暗い配色なら true
 */
export function isDark(
  spec: ThemeSpec,
  systemDark: boolean,
  fixed: FixedAppearance | null = null,
): boolean {
  const normalized = normalizeThemeSpec(spec);
  if (normalized.themeId === HIGH_CONTRAST_THEME_ID) return true;
  if (fixed) return fixed === "dark";
  return normalized.appearance === "dark" || (normalized.appearance === "system" && systemDark);
}

/**
 * ウィンドウ自体の明暗（タイトルバーやガラスの素材）を返す。OS に合わせるときは null。
 * 見た目が明暗を固定していれば、その明暗にする。
 *
 * @param spec テーマの指定
 * @param fixed 見た目が固定している明暗（固定していなければ null）
 * @returns "light"・"dark"・null
 */
export function windowThemeOf(
  spec: ThemeSpec,
  fixed: FixedAppearance | null = null,
): FixedAppearance | null {
  const normalized = normalizeThemeSpec(spec);
  if (normalized.themeId === HIGH_CONTRAST_THEME_ID) return "dark";
  if (fixed) return fixed;
  return normalized.appearance === "system" ? null : normalized.appearance;
}

/**
 * 強調色とその上の文字色を決める。文字とのコントラストが 4.5:1 に届かなければ、強調色の明るさを寄せる。
 * 面の上で文字に使う強調色は、渡された面の色に対して 4.5:1 を確保する（面を渡さなければ、明暗ごとの白・濃い灰と比べる）。
 *
 * @param spec テーマの指定（古い ID も可。関数の中でそろえる）
 * @param dark 暗い配色か
 * @param surface 文字用の強調色を置く面の色（省略時は明暗ごとの既定の面）
 * @returns 強調色・その上の文字色・面の上で文字に使う強調色
 */
export function accentColors(
  spec: ThemeSpec,
  dark: boolean,
  surface: Rgb = FALLBACK_SURFACE[dark ? "dark" : "light"],
): { accent: string; accentFg: string; accentText: string } {
  const normalized = normalizeThemeSpec(spec);
  if (normalized.themeId === HIGH_CONTRAST_THEME_ID) {
    return {
      accent: HIGH_CONTRAST_TOKENS.accent,
      accentFg: HIGH_CONTRAST_TOKENS["accent-fg"],
      accentText: HIGH_CONTRAST_TOKENS["accent-text"],
    };
  }
  const base =
    normalized.themeId === CUSTOM_THEME_ID && normalized.themeColor
      ? parseHex(normalized.themeColor)!
      : parseHex(findPreset(normalized.themeId)![dark ? "dark" : "light"])!;
  const fg = contrastRatio(base, WHITE) >= contrastRatio(base, INK) ? WHITE : INK;
  const accent = ensureContrast(base, fg, MIN_TEXT_CONTRAST, fg === WHITE ? BLACK : WHITE);
  const accentText = ensureContrast(base, surface, MIN_TEXT_CONTRAST, dark ? WHITE : BLACK);
  return { accent: toHex(accent), accentFg: toHex(fg), accentText: toHex(accentText) };
}

/**
 * 見た目（テーマの CSS）が `:root` に書いた宣言を読む。明暗の固定（`--theme-appearance: light | dark`）と、
 * OS の透過を使うか（`--theme-translucency: supported`）。
 *
 * @param element 読む要素（宣言は子孫にも受け継がれる）
 * @returns 明暗の固定と透過の対応
 */
export function readSkinTraits(element: Element): SkinTraits {
  const style = getComputedStyle(element);
  const appearance = style.getPropertyValue(APPEARANCE_PROPERTY).trim();
  return {
    appearance: appearance === "light" || appearance === "dark" ? appearance : null,
    translucency: style.getPropertyValue(TRANSLUCENCY_PROPERTY).trim() === TRANSLUCENCY_SUPPORTED,
  };
}

/**
 * CSS の色の式を、その要素の中での実際の色にする。仮の要素に色として当て、ブラウザが計算した値を読む。
 * `var()` や `color-mix()` を含む式も、その要素の変数で計算される。
 *
 * @param scope 計算する場所の要素
 * @param expression CSS の色の式
 * @returns 色。読めなければ null
 */
function resolveCssColor(scope: HTMLElement, expression: string): Rgb | null {
  const probe = document.createElement("span");
  probe.hidden = true;
  probe.style.color = expression;
  scope.appendChild(probe);
  const color = parseCssColor(getComputedStyle(probe).color);
  probe.remove();
  return color;
}

/**
 * 接続のテーマ（色と明暗）を、要素（画面全体か、色の選択画面の見本）に当てる。見た目の CSS が先に入っていること。
 * 見た目の宣言を読んで明暗と透過を決め、`data-appearance`・`data-translucent`（画面全体だけ）・`data-accent-fg`・
 * `data-theme` と `color-scheme` を書く。強調色・その上の文字色・文字用の強調色だけを inline の変数に書き、
 * 文字用の強調色は、見た目が宣言した基準の面（`--theme-contrast-surface`、なければ `--surface`）に対して 4.5:1 にする。
 * ハイコントラストは、すべての色を inline に書いて見た目の色を上書きする。
 *
 * @param target 当てる要素
 * @param spec 接続のテーマの指定
 * @param env OS が暗い配色か・OS の透過を使える状態か（見本では使えない状態を渡す）
 * @returns ウィンドウの明暗と、読んだ見た目の宣言
 */
export function applyTheme(
  target: HTMLElement,
  spec: ThemeSpec,
  env: ThemeEnvironment,
): AppliedTheme {
  const normalized = normalizeThemeSpec(spec);
  const highContrast = normalized.themeId === HIGH_CONTRAST_THEME_ID;
  const traits = readSkinTraits(target);
  const dark = isDark(normalized, env.systemDark, traits.appearance);
  const translucent = env.translucencyAvailable && traits.translucency && !highContrast;
  const appearance = dark ? "dark" : "light";
  target.dataset.theme = normalized.themeColor ?? normalized.themeId;
  target.dataset.appearance = appearance;
  target.style.colorScheme = appearance;
  target.toggleAttribute(TRANSLUCENT_ATTRIBUTE, translucent);
  for (const name of TOKEN_NAMES) target.style.removeProperty(`--${name}`);
  if (highContrast) {
    for (const name of TOKEN_NAMES)
      target.style.setProperty(`--${name}`, HIGH_CONTRAST_TOKENS[name]);
  } else {
    const { accent, accentFg } = accentColors(normalized, dark);
    target.style.setProperty("--accent", accent);
    target.style.setProperty("--accent-fg", accentFg);
    const surface = resolveCssColor(target, CONTRAST_SURFACE_COLOR) ?? FALLBACK_SURFACE[appearance];
    target.style.setProperty("--accent-text", accentColors(normalized, dark, surface).accentText);
  }
  const accentFg = parseHex(target.style.getPropertyValue("--accent-fg"))!;
  target.dataset.accentFg = luminance(accentFg) > ACCENT_FG_LIGHT_LUMINANCE ? "light" : "dark";
  return { windowTheme: windowThemeOf(normalized, traits.appearance), traits };
}

/**
 * テーマの名前を返す。一覧や接続カードの表示に使う。
 *
 * @param spec テーマの指定
 * @returns 色と明暗の名前
 */
export function themeLabel(spec: ThemeSpec): string {
  const normalized = normalizeThemeSpec(spec);
  if (normalized.themeId === HIGH_CONTRAST_THEME_ID) return "ハイコントラスト";
  const color =
    normalized.themeId === CUSTOM_THEME_ID
      ? `任意の色 ${normalized.themeColor}`
      : (findPreset(normalized.themeId)?.label ?? normalized.themeId);
  const appearance = APPEARANCE_OPTIONS.find((option) => option.id === normalized.appearance);
  return normalized.appearance === "system" ? color : `${color}・${appearance?.label}`;
}
