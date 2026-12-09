import { create } from "zustand";

interface DatabaseSwitcherState {
  workspaceId: string | null;
  open: (workspaceId: string) => void;
  close: () => void;
}

/**
 * DB を切り替える一覧のダイアログを、どのワークスペースで開いているか。ショートカット・サイドバーのメニュー・
 * スキーマツリーのどこから開いても、同じダイアログを使う。
 */
export const useDatabaseSwitcher = create<DatabaseSwitcherState>((set) => ({
  workspaceId: null,
  open: (workspaceId) => set({ workspaceId }),
  close: () => set({ workspaceId: null }),
}));
