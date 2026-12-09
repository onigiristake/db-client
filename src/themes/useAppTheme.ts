import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useAppearance } from "../stores/appearance";
import { useSettings } from "../stores/settings";
import { useSkins } from "../stores/skins";
import { SIMPLE_SKIN_ID, applySkinCss, findBuiltinSkin } from "./skins";
import { DEFAULT_THEME_ID, applyTheme, type FixedAppearance, type ThemeSpec } from "./themes";

const DARK_QUERY = "(prefers-color-scheme: dark)";

interface SkinCss {
  id: string;
  css: string;
}

/**
 * OS（またはウィンドウ）の明暗の変化を購読する。
 *
 * @param onChange 変化したときに呼ぶ処理
 * @returns 購読をやめる処理
 */
function subscribeDark(onChange: () => void): () => void {
  const media = window.matchMedia(DARK_QUERY);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

/**
 * 今の明暗が暗い配色かを返す。
 *
 * @returns 暗い配色なら true
 */
function readDark(): boolean {
  return window.matchMedia(DARK_QUERY).matches;
}

/**
 * OS が暗い配色かを返し、切り替わったら描き直す。ウィンドウの明暗を固定している間は、その明暗を返す。
 *
 * @returns 暗い配色なら true
 */
export function useSystemDark(): boolean {
  return useSyncExternalStore(subscribeDark, readDark);
}

/**
 * 設定の見た目の CSS を返す。組み込みにない ID（以前の版で保存した、今はない見た目など）は Simple にする。
 *
 * @param skin 設定の見た目の ID
 * @returns 見た目の ID と CSS
 */
function skinCssOf(skin: string): SkinCss {
  const builtin = findBuiltinSkin(skin);
  return builtin ? { id: builtin.id, css: builtin.css } : { id: SIMPLE_SKIN_ID, css: "" };
}

/**
 * 画面全体に見た目とテーマを当てる。設定の見た目（テーマの CSS）を入れたうえで、表示中の接続のテーマ（色と明暗）を当てる
 * （接続一覧の表示中は既定の色を OS の明暗で当てる）。明暗の固定・透過・文字用の強調色の基準の面は、見た目の CSS の宣言に従う。
 * 透過は、OS の効果がかかっていて「透明効果を減らす」がオフのときだけ許す。ウィンドウ自体の明暗（タイトルバーなど）もテーマに合わせる。
 *
 * @param spec 表示中の接続のテーマ（接続一覧の表示中は null）
 */
export function useAppTheme(spec: ThemeSpec | null): void {
  const systemDark = useSystemDark();
  const skin = useSettings((state) => state.settings.skin);
  const reduceTransparency = useSettings((state) => state.settings.reduceTransparency);
  const material = useAppearance((state) => state.material);
  const markApplied = useSkins((state) => state.markApplied);
  const { id: skinId, css: skinText } = skinCssOf(skin);
  const windowTheme = useRef<FixedAppearance | null | undefined>(undefined);
  const themeId = spec?.themeId ?? DEFAULT_THEME_ID;
  const themeColor = spec?.themeColor ?? null;
  const appearance = spec?.appearance ?? null;

  useLayoutEffect(() => {
    const root = document.documentElement;
    applySkinCss(skinText);
    root.dataset.skin = skinId;
    const applied = applyTheme(
      root,
      { themeId, themeColor, appearance },
      { systemDark, translucencyAvailable: material !== "none" && !reduceTransparency },
    );
    markApplied(applied.traits.appearance);
    if (windowTheme.current === applied.windowTheme) return;
    windowTheme.current = applied.windowTheme;
    getCurrentWindow()
      .setTheme(applied.windowTheme)
      .catch((error) => console.warn("ウィンドウの明暗を変更できません", error));
  }, [
    skinId,
    skinText,
    themeId,
    themeColor,
    appearance,
    systemDark,
    material,
    reduceTransparency,
    markApplied,
  ]);
}
