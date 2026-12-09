import { toast } from "../../components/ui/toast";

export const CREATE_SELECT_EVENT = "schema-create-select";

/**
 * スキーマツリーで選んでいるテーブルの SELECT 文を作るよう頼む。選択はスキーマツリーの中にしかないので、
 * 接続の ID を添えた画面の中のイベントで頼み、受け取ったスキーマツリーが処理したらイベントを取り消す。
 * 処理されなかったとき（選んでいない・ツリーを出していない・DB を選んでいない）は、使い方を知らせる。
 *
 * @param workspaceId 対象の接続のワークスペース ID
 */
export function requestCreateSelect(workspaceId: string): void {
  const event = new CustomEvent<string>(CREATE_SELECT_EVENT, {
    detail: workspaceId,
    cancelable: true,
  });
  const handled = !window.dispatchEvent(event);
  if (!handled) toast.info("スキーマツリーでテーブルを選んでから使ってください");
}
