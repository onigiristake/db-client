import { useEffect, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { api, errorMessage } from "../lib/ipc";
import { toast } from "../components/ui/toast";
import { useWorkspaces } from "../stores/workspaces";

const PATH_SEPARATOR = /[\\/]/;

/**
 * ファイルの場所から、ファイル名だけを取り出す。
 *
 * @param path ファイルの場所
 * @returns ファイル名
 */
function fileNameOf(path: string): string {
  return path.split(PATH_SEPARATOR).pop() ?? path;
}

/**
 * ドロップされた SQL ファイルを、表示中の接続で 1 つずつ読んで、ファイル名のクエリタブで開く。
 * 接続一覧の表示中は開かずに案内を出す。読めないファイルは、ファイル名と理由を出して飛ばす。
 *
 * @param paths ドロップされたファイルの場所
 */
async function openDroppedFiles(paths: readonly string[]): Promise<void> {
  const { workspaces, activeId } = useWorkspaces.getState();
  const workspace = workspaces.find((w) => w.id === activeId);
  if (!workspace) {
    toast.info("SQL ファイルは、接続を開いてからドロップしてください");
    return;
  }
  for (const path of paths) {
    try {
      const file = await api.sqlFileRead(path);
      useWorkspaces.getState().openSql(workspace.id, file.sql, file.name);
    } catch (error) {
      toast.error(`「${fileNameOf(path)}」を開けません\n${errorMessage(error)}`);
    }
  }
}

/**
 * ウィンドウへのファイルのドラッグ＆ドロップを受け取り、落とされた SQL ファイルをクエリタブで開く。
 *
 * @returns ファイルをウィンドウの上に重ねている間は true
 */
export function useSqlFileDrop(): boolean {
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    const unlisten = getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (payload.type === "enter" || payload.type === "over") {
        setDragging(true);
        return;
      }
      setDragging(false);
      if (payload.type === "drop") void openDroppedFiles(payload.paths);
    });
    return () => {
      void unlisten.then((stop) => stop());
    };
  }, []);

  return dragging;
}
