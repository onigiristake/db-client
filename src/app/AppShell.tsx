import { useState } from "react";
import { Lock, LockOpen } from "lucide-react";
import { cn } from "../lib/cn";
import { Dialog } from "../components/ui/dialog";
import { errorMessage, type ConnectionProfile } from "../lib/ipc";
import { toast } from "../components/ui/toast";
import { useConnections } from "../stores/connections";
import { useModalWindow } from "../stores/modalWindow";
import { useSettings } from "../stores/settings";
import { useWorkspaces } from "../stores/workspaces";
import { MACOS_PLATFORM, useAppearance } from "../stores/appearance";
import { useAppTheme } from "../themes/useAppTheme";
import { ConnectionList } from "../features/connections/ConnectionList";
import { WorkspaceView } from "../features/workspace/WorkspaceView";
import { DatabaseSwitcher } from "../features/workspace/DatabaseSwitcher";
import { useAppShortcuts } from "./useAppShortcuts";
import { ConnectionRail } from "./ConnectionRail";
import { useSqlFileDrop } from "./useSqlFileDrop";
import { useWindowMode } from "./useWindowMode";
import {
  accessOf,
  restrictedLabels,
  withDataEditUnlocked,
} from "../features/profiles/accessProfiles";

/**
 * アプリの枠。上にヘッダーを置き、表示中の接続のテーマを画面全体に当てる。
 * 接続を 1 つも開いていないときは、ウィンドウを小さくして接続一覧だけを出す。
 * 接続を開いているときは、左端に開いている接続の縦のタブを置いて接続画面を出し、縦のタブの「接続一覧」で一覧をパネルで開く。
 * 設定ボタンは、接続画面では縦のタブの列の最下部に、接続一覧だけの画面では一覧の上の行の右端に置き、設定は別ウィンドウで開く。
 * 別ウィンドウ（設定・接続の編集）を開いている間は、画面全体を透明な覆いで隠して操作を受け付けない。
 * ヘッダーはウィンドウを掴んで動かせる領域にし、macOS では信号ボタンの分だけ左を空ける。
 * 表示中の接続に制限のあるプロファイルが付いていれば、ヘッダーの左に鍵とプロファイル名を出す。
 * その接続でテーブルデータの編集の禁止を一時的に解除していれば、警告の色でその印も出す（鍵は残りの禁止があるときだけ出す）。
 * SQL ファイルをウィンドウの上に重ねている間は、開けることを幕で知らせる。
 *
 * @returns アプリの画面
 */
export function AppShell() {
  const workspaces = useWorkspaces((state) => state.workspaces);
  const activeId = useWorkspaces((state) => state.activeId);
  const profiles = useConnections((state) => state.profiles);
  const accessProfiles = useSettings((state) => state.settings.profiles);
  const modalOpen = useModalWindow((state) => state.open);
  const openModal = useModalWindow((state) => state.openModal);
  const [connectionsOpen, setConnectionsOpen] = useState(false);
  const platform = useAppearance((state) => state.platform);
  const dropping = useSqlFileDrop();

  /**
   * 接続定義の最新の内容を返す。編集でテーマを変えた場合も、開いている接続に反映するため。
   *
   * @param connection 接続を開いたときの接続定義
   * @returns 保存済みの最新の接続定義（見つからなければ開いたときのもの）
   */
  const latestOf = (connection: ConnectionProfile) =>
    profiles.find((p) => p.id === connection.id) ?? connection;

  /**
   * 設定を別ウィンドウで開く。開けなければ理由を出す。
   */
  const openSettings = () => {
    openModal({ kind: "settings", title: "設定" }).catch((error) =>
      toast.error(`設定を開けません: ${errorMessage(error)}`),
    );
  };

  const connected = workspaces.length > 0;
  const active = workspaces.find((w) => w.id === activeId) ?? null;
  const activeAccess = active
    ? withDataEditUnlocked(
        accessOf(latestOf(active.connection), accessProfiles),
        active.dataEditUnlocked,
      )
    : null;
  const deniedLabels = activeAccess ? restrictedLabels(activeAccess.restrictions) : [];
  useAppTheme(active ? latestOf(active.connection) : null);
  useAppShortcuts();
  useWindowMode(connected);

  return (
    <div className="flex h-full flex-col">
      <header
        data-tauri-drag-region
        data-titlebar
        data-connected={active ? "" : undefined}
        className={cn(
          "flex h-7 shrink-0 items-center gap-2 pr-2",
          platform === MACOS_PLATFORM ? "pl-[84px]" : "pl-3",
        )}
      >
        {activeAccess && deniedLabels.length > 0 && (
          <span
            className="flex shrink-0 items-center gap-1 px-2 py-0.5 text-xs font-semibold text-muted"
            title={`禁止: ${deniedLabels.join("・")}`}
          >
            <Lock size={12} aria-hidden="true" />
            {activeAccess.profileName}
          </span>
        )}
        {active?.dataEditUnlocked && (
          <span
            data-ui="data-edit-unlocked"
            className="flex shrink-0 items-center gap-1 px-2 py-0.5 text-xs font-semibold text-warning"
            title="接続を閉じるか再接続すると元に戻ります"
          >
            <LockOpen size={12} aria-hidden="true" />
            編集を一時許可中
          </span>
        )}
        <div data-tauri-drag-region className="h-full min-w-4 flex-1" />
      </header>
      <div className="flex min-h-0 flex-1">
        {connected && (
          <ConnectionRail
            onShowConnections={() => setConnectionsOpen(true)}
            onOpenSettings={openSettings}
          />
        )}
        <main className="relative min-w-0 flex-1">
          {!connected && (
            <ConnectionList
              onConnected={() => setConnectionsOpen(false)}
              onOpenSettings={openSettings}
            />
          )}
          {workspaces.map((workspace) => (
            <WorkspaceView
              key={workspace.id}
              workspace={workspace}
              visible={workspace.id === activeId}
            />
          ))}
        </main>
      </div>
      {dropping && (
        <div
          data-ui="drop-overlay"
          className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-black/30"
        >
          <p className="ornament px-6 py-4 text-sm font-semibold">
            {active
              ? "ドロップすると SQL ファイルを新しいタブで開きます"
              : "SQL ファイルは、接続を開いてからドロップしてください"}
          </p>
        </div>
      )}
      <Dialog
        open={connected && connectionsOpen}
        onOpenChange={setConnectionsOpen}
        title="接続一覧"
        className="h-[460px] w-[720px]"
      >
        <ConnectionList onConnected={() => setConnectionsOpen(false)} />
      </Dialog>
      <DatabaseSwitcher />
      {modalOpen && <div data-ui="modal-blocker" className="fixed inset-0 z-[100]" />}
    </div>
  );
}
