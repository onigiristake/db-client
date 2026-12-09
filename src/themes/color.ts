export interface Rgb {
  r: number;
  g: number;
  b: number;
}

export const WHITE: Rgb = { r: 255, g: 255, b: 255 };
export const BLACK: Rgb = { r: 0, g: 0, b: 0 };

const HEX_COLOR = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i;
const CHANNEL_MAX = 255;
const LINEAR_THRESHOLD = 0.04045;
const LINEAR_SLOPE = 12.92;
const GAMMA_OFFSET = 0.055;
const GAMMA_SCALE = 1.055;
const GAMMA = 2.4;
const LUMINANCE_WEIGHTS = { r: 0.2126, g: 0.7152, b: 0.0722 };
const CONTRAST_OFFSET = 0.05;
const ADJUST_STEP = 0.04;
const RGB_FUNCTION = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i;
const SRGB_FUNCTION = /^color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/i;

/**
 * `#RRGGBB` の文字列を読む。
 *
 * @param hex 色の文字列
 * @returns 色。形が違えば null
 */
export function parseHex(hex: string): Rgb | null {
  const match = HEX_COLOR.exec(hex.trim());
  if (!match) return null;
  return {
    r: Number.parseInt(match[1]!, 16),
    g: Number.parseInt(match[2]!, 16),
    b: Number.parseInt(match[3]!, 16),
  };
}

/**
 * ブラウザが返す色の文字列（`getComputedStyle` の値）を読む。`#RRGGBB`、`rgb()`・`rgba()`、
 * `color(srgb r g b)`（`color-mix()` の結果などで返る形）を読める。透明度は無視する。
 *
 * @param value 色の文字列
 * @returns 色。読めない形なら null
 */
export function parseCssColor(value: string): Rgb | null {
  const text = value.trim();
  const hex = parseHex(text);
  if (hex) return hex;
  const rgb = RGB_FUNCTION.exec(text);
  if (rgb) return { r: Number(rgb[1]), g: Number(rgb[2]), b: Number(rgb[3]) };
  const srgb = SRGB_FUNCTION.exec(text);
  if (srgb) {
    return {
      r: Number(srgb[1]) * CHANNEL_MAX,
      g: Number(srgb[2]) * CHANNEL_MAX,
      b: Number(srgb[3]) * CHANNEL_MAX,
    };
  }
  return null;
}

/**
 * 色を `#RRGGBB`（大文字）にする。
 *
 * @param color 色
 * @returns 色の文字列
 */
export function toHex(color: Rgb): string {
  const channel = (value: number) =>
    Math.round(Math.min(CHANNEL_MAX, Math.max(0, value)))
      .toString(16)
      .padStart(2, "0");
  return `#${channel(color.r)}${channel(color.g)}${channel(color.b)}`.toUpperCase();
}

/**
 * 2 つの色を混ぜる。
 *
 * @param from 元の色
 * @param to 混ぜる色
 * @param amount `to` の割合（0〜1）
 * @returns 混ぜた色
 */
export function mix(from: Rgb, to: Rgb, amount: number): Rgb {
  const ratio = Math.min(1, Math.max(0, amount));
  return {
    r: from.r + (to.r - from.r) * ratio,
    g: from.g + (to.g - from.g) * ratio,
    b: from.b + (to.b - from.b) * ratio,
  };
}

/**
 * 透明度付きの CSS の色にする。
 *
 * @param color 色
 * @param alpha 不透明度（0〜1）
 * @returns `rgba(...)` の文字列
 */
export function rgba(color: Rgb, alpha: number): string {
  const round = (value: number) => Math.round(Math.min(CHANNEL_MAX, Math.max(0, value)));
  return `rgba(${round(color.r)}, ${round(color.g)}, ${round(color.b)}, ${alpha})`;
}

/**
 * 相対輝度（WCAG 2 の定義）を返す。
 *
 * @param color 色
 * @returns 0（黒）〜1（白）
 */
export function luminance(color: Rgb): number {
  const linear = (value: number) => {
    const c = value / CHANNEL_MAX;
    return c <= LINEAR_THRESHOLD ? c / LINEAR_SLOPE : ((c + GAMMA_OFFSET) / GAMMA_SCALE) ** GAMMA;
  };
  return (
    LUMINANCE_WEIGHTS.r * linear(color.r) +
    LUMINANCE_WEIGHTS.g * linear(color.g) +
    LUMINANCE_WEIGHTS.b * linear(color.b)
  );
}

/**
 * 2 つの色のコントラスト比（WCAG 2 の定義）を返す。
 *
 * @param a 色
 * @param b 色
 * @returns 1〜21 の比
 */
export function contrastRatio(a: Rgb, b: Rgb): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (light + CONTRAST_OFFSET) / (dark + CONTRAST_OFFSET);
}

/**
 * `against` とのコントラスト比が `minRatio` 以上になるまで、`color` を `toward` に少しずつ寄せる。
 * 最初から満たしていればそのまま返す。寄せた色は `#RRGGBB` で表せる整数の値に丸めてから比べるので、
 * 16 進の文字列にしてもコントラスト比は下がらない。
 *
 * @param color 調整する色
 * @param against 比べる色
 * @param minRatio 必要なコントラスト比
 * @param toward 寄せる先の色（明るくするなら白、暗くするなら黒）
 * @returns 調整した色
 */
export function ensureContrast(color: Rgb, against: Rgb, minRatio: number, toward: Rgb): Rgb {
  let current = color;
  for (let amount = ADJUST_STEP; contrastRatio(current, against) < minRatio && amount <= 1;) {
    current = parseHex(toHex(mix(color, toward, amount)))!;
    amount += ADJUST_STEP;
  }
  return contrastRatio(current, against) < minRatio ? toward : current;
}
