import { create } from "zustand";
import type { WindowMaterial } from "../lib/ipc";

export const MACOS_PLATFORM = "macos";

interface AppearanceState {
  platform: string | null;
  material: WindowMaterial;
  setWindowInfo: (platform: string, material: WindowMaterial) => void;
}

/**
 * 起動直後の OS の見込みを返す。`app_info` が届くまでの間も、macOS の信号ボタンの分の余白を空けておくため。
 *
 * @returns macOS と見込めれば "macos"、それ以外は null
 */
function guessPlatform(): string | null {
  return typeof navigator !== "undefined" && /Mac/.test(navigator.userAgent)
    ? MACOS_PLATFORM
    : null;
}

/**
 * OS の種類と、ウィンドウの背景にかけた OS の効果。起動時に `app_info` から受け取るまでは、
 * OS は見込みの値を使い、背景は不透明で描く。
 */
export const useAppearance = create<AppearanceState>((set) => ({
  platform: guessPlatform(),
  material: "none",
  setWindowInfo: (platform, material) => set({ platform, material }),
}));
