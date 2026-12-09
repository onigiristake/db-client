import { useEffect, useState } from "react";
import { api, errorMessage, type ModalRequest } from "../lib/ipc";
import { ConnectionEditor } from "../features/connections/ConnectionEditor";
import { PromptHost } from "../features/prompts/PromptHost";
import { SettingsDialog } from "../features/settings/SettingsDialog";
import { ConfirmHost } from "../components/ui/confirm";
import { Toaster, toast } from "../components/ui/toast";
import { useAppearance } from "../stores/appearance";
import { useConnections } from "../stores/connections";
import { useSettings } from "../stores/settings";
import { useAppTheme } from "../themes/useAppTheme";

/**
 * 別ウィンドウ（設定・接続の編集）のルート。開く内容・設定・接続定義・ウィンドウの情報を読み込んでから、
 * 内容に合わせて設定か接続の編集を出す（設定の画面は開いた時点の設定を元にするため、読み込み前には出さない）。
 * 色は既定の色と OS の明暗で描き、このウィンドウには OS の透過の効果をかけない。
 * 接続テストで出る確認（SSH のホスト鍵など）もこのウィンドウで出す。
 *
 * @returns 別ウィンドウの画面
 */
export function ModalApp() {
  const [request, setRequest] = useState<ModalRequest | null>(null);
  const loadConnections = useConnections((state) => state.load);
  const loadSettings = useSettings((state) => state.load);
  const setWindowInfo = useAppearance((state) => state.setWindowInfo);
  useAppTheme(null);

  useEffect(() => {
    Promise.all([api.windowModalRequest(), api.appInfo(), loadSettings(), loadConnections()])
      .then(([next, info]) => {
        setWindowInfo(info.platform, "none");
        setRequest(next);
      })
      .catch((error) => toast.error(`画面を開けません: ${errorMessage(error)}`));
  }, [loadConnections, loadSettings, setWindowInfo]);

  /**
   * このウィンドウを閉じる。保存して閉じるときは、メインのウィンドウに出す知らせを渡す。
   *
   * @param notice メインに出す知らせ（なければ省略）
   */
  const close = (notice?: string) => {
    api.windowCloseModal(notice ?? null).catch((error) => toast.error(errorMessage(error)));
  };

  return (
    <>
      {request?.kind === "settings" && <SettingsDialog onClose={close} />}
      {request?.kind === "connectionEditor" && (
        <ConnectionEditor initial={request.payload} onClose={close} />
      )}
      <PromptHost />
      <ConfirmHost />
      <Toaster />
    </>
  );
}
