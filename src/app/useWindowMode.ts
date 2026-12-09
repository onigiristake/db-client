import { useEffect, useRef } from "react";
import { api, errorMessage } from "../lib/ipc";
import { toast } from "../components/ui/toast";

/**
 * 開いている接続の有無に合わせてウィンドウの大きさを切り替える。接続がなければ接続一覧だけの小さい大きさ（固定）にし、
 * 接続を開いたら接続画面の大きさ（前の大きさ・位置）に戻す。切り替えは Rust 側の 1 つのコマンドでまとめて行い、
 * 段階的に大きさが変わって見えないようにする。接続画面の最小サイズは、大きさを戻したあとで付ける（先に付けると広がる途中が見えるため）。
 * 起動時のウィンドウは設定（tauri.conf.json）で小さく出るので、最初は何もしない。
 * 切り替えは順に行い、失敗したら理由を出す。
 *
 * @param connected 開いている接続があるか
 */
export function useWindowMode(connected: boolean): void {
  const previous = useRef<boolean | null>(null);
  const queue = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    if (previous.current === connected) return;
    const firstRun = previous.current === null;
    previous.current = connected;
    if (firstRun && !connected) return;
    queue.current = queue.current
      .then(async () => {
        await api.windowSetCompact(!connected);
        if (connected) await api.windowApplyWorkspaceMinSize();
      })
      .catch((error) => toast.error(`ウィンドウの大きさを変えられません: ${errorMessage(error)}`));
  }, [connected]);
}
