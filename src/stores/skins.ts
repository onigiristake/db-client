import { create } from "zustand";
import type { FixedAppearance } from "../themes/themes";

interface SkinsState {
  fixedAppearance: FixedAppearance | null;
  appliedRevision: number;
  markApplied: (fixedAppearance: FixedAppearance | null) => void;
}

/**
 * 画面に当てている見た目の状態。今の見た目が固定している明暗と、見た目を画面に当て直すたびに増える数
 * （当てたあとのレイアウトを測り直すきっかけ）を持つ。
 */
export const useSkins = create<SkinsState>((set, get) => ({
  fixedAppearance: null,
  appliedRevision: 0,
  markApplied: (fixedAppearance) =>
    set({ fixedAppearance, appliedRevision: get().appliedRevision + 1 }),
}));
