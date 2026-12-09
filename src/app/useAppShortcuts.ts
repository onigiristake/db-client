import { useEffect } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { errorMessage, onMenuCommand, type MenuCommand } from "../lib/ipc";
import { toast } from "../components/ui/toast";
import { useAppearance } from "../stores/appearance";
import { useModalWindow } from "../stores/modalWindow";
import { useSettings } from "../stores/settings";
import { useWorkspaces } from "../stores/workspaces";
import { openDatabaseSwitcher } from "../features/workspace/databaseSwitch";
import { requestCreateSelect } from "../features/workspace/createSelect";
import { actionFor, resolveShortcuts, type ShortcutAction } from "./shortcutKeys";

const OPEN_DIALOG_SELECTOR =
  '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]';

export const APP_ACTIONS: readonly ShortcutAction[] = [
  "newQuery",
  "closeTab",
  "switchDatabase",
  "toggleSidebar",
  "createSelect",
  "closeWindow",
];

/**
 * 画面全体の操作を実行する。ダイアログか別ウィンドウ（設定・接続の編集）を開いている間は何もしない。
 * 新しいクエリタブ・タブを閉じる・DB の切り替え・サイドバーの開閉・SELECT 文を作るは、表示中の接続に対して行い、
 * 接続一覧の表示中は何もしない。SELECT 文は、スキーマツリーで選んでいるテーブルについて作る。
 * タブを閉じる操作は、タブがひとつもなければ接続を閉じる。
 *
 * @param action 操作の名前
 */
export function runAppAction(action: ShortcutAction): void {
  if (useModalWindow.getState().open || document.querySelector(OPEN_DIALOG_SELECTOR) !== null)
    return;
  if (action === "closeWindow") {
    getCurrentWindow()
      .close()
      .catch((error) => toast.error(`ウィンドウを閉じられません: ${errorMessage(error)}`));
    return;
  }
  const { workspaces, activeId, addQueryTab, closeTab, close, toggleSidebar } =
    useWorkspaces.getState();
  const workspace = workspaces.find((w) => w.id === activeId);
  if (!workspace) return;
  if (action === "newQuery") {
    addQueryTab(workspace.id);
  } else if (action === "closeTab") {
    if (workspace.activeTabId) closeTab(workspace.id, workspace.activeTabId);
    else if (workspace.tabs.length === 0) {
      close(workspace.id).catch((error) => toast.error(errorMessage(error)));
    }
  } else if (action === "switchDatabase") {
    openDatabaseSwitcher(workspace);
  } else if (action === "toggleSidebar") {
    toggleSidebar(workspace.id);
  } else if (action === "createSelect") {
    requestCreateSelect(workspace.id);
  }
}

/**
 * macOS のメニュー（クリック）からの操作を実行する。
 *
 * @param command メニューの操作の名前
 */
function runMenuCommand(command: MenuCommand): void {
  runAppAction(command === "newQuery" ? "newQuery" : "closeTab");
}

/**
 * 画面全体のショートカット（新しいクエリタブ・タブを閉じる・DB の切り替え・サイドバーの開閉・SELECT 文を作る・
 * ウィンドウを閉じる）を有効にする。
 * キーは設定のもの（書いていなければ既定）を、押したときに読むので、設定を変えるとすぐに効く。
 * キーを押し続けたときの繰り返しでは動かさない（タブを閉じ続けて接続やほかの接続のタブまで閉じないように）。
 * SQL の実行のショートカットはエディタが受け取る。macOS のメニューをクリックしたときも同じ処理を使う。
 */
export function useAppShortcuts(): void {
  const platform = useAppearance((state) => state.platform);

  useEffect(() => {
    const unlisten = onMenuCommand(runMenuCommand);
    /**
     * キー操作がショートカットなら、ブラウザの既定の動きを止めて実行する。
     *
     * @param event キー操作
     */
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented || event.repeat) return;
      const shortcuts = resolveShortcuts(useSettings.getState().settings.shortcuts);
      const action = actionFor(event, shortcuts, platform, APP_ACTIONS);
      if (!action) return;
      event.preventDefault();
      runAppAction(action);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      void unlisten.then((stop) => stop());
    };
  }, [platform]);
}
