import type { KeyboardEvent } from "react";

/**
 * Enter・Space キーでタブを選べるようにする。タブの中のボタン（閉じるなど）で押したキーは、ボタン自身に任せる。
 *
 * @param event キーボードイベント
 * @param select 選ぶ処理
 */
export function onTabKeyDown(event: KeyboardEvent<HTMLElement>, select: () => void): void {
  if (event.target !== event.currentTarget) return;
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    select();
  }
}
