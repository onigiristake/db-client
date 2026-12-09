import { useEffect } from "react";
import { api, errorMessage, onModalClosed, onSessionLost } from "./lib/ipc";
import { AppShell } from "./app/AppShell";
import { PromptHost } from "./features/prompts/PromptHost";
import { ConfirmHost } from "./components/ui/confirm";
import { Toaster, toast } from "./components/ui/toast";
import { useConnections } from "./stores/connections";
import { useSettings } from "./stores/settings";
import { useRowKeys } from "./stores/rowKeys";
import { useAppearance } from "./stores/appearance";
import { useModalWindow } from "./stores/modalWindow";
import { useWorkspaces } from "./stores/workspaces";

/**
 * アプリのルート。起動時に接続定義・設定・行を特定する列・ウィンドウの情報を読み込み、切断の通知を受け取る。
 * 別ウィンドウ（設定・接続の編集）が閉じたら、そこで保存された内容を反映するために接続定義・設定・行を特定する列を読み直し、
 * 保存したときの知らせを出す。
 *
 * @returns アプリ
 */
export default function App() {
  const loadConnections = useConnections((state) => state.load);
  const loadSettings = useSettings((state) => state.load);
  const loadRowKeys = useRowKeys((state) => state.load);
  const markLost = useWorkspaces((state) => state.markLost);
  const setWindowInfo = useAppearance((state) => state.setWindowInfo);
  const markModalClosed = useModalWindow((state) => state.markClosed);

  useEffect(() => {
    /**
     * 接続定義・設定・行を特定する列を読み込む。
     */
    const loadStores = () => {
      loadConnections().catch((error) =>
        toast.error(`接続の一覧を読み込めません: ${errorMessage(error)}`),
      );
      loadSettings().catch((error) => toast.error(`設定を読み込めません: ${errorMessage(error)}`));
      loadRowKeys().catch((error) =>
        toast.error(`行を特定する列の設定を読み込めません: ${errorMessage(error)}`),
      );
    };
    loadStores();
    api
      .appInfo()
      .then((info) => {
        setWindowInfo(info.platform, info.windowMaterial);
        info.startupWarnings.forEach((warning) => toast.error(warning));
      })
      .catch((error) => toast.error(errorMessage(error)));
    const unlistenLost = onSessionLost((event) => markLost(event.sessionId));
    const unlistenModal = onModalClosed((notice) => {
      markModalClosed();
      loadStores();
      if (notice) toast.success(notice);
    });
    return () => {
      void unlistenLost.then((stop) => stop());
      void unlistenModal.then((stop) => stop());
    };
  }, [loadConnections, loadSettings, loadRowKeys, markLost, setWindowInfo, markModalClosed]);

  return (
    <>
      <AppShell />
      <PromptHost />
      <ConfirmHost />
      <Toaster />
    </>
  );
}
