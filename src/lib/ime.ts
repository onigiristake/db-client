import type { KeyboardEvent } from "react";

const IME_PROCESS_KEY_CODE = 229;

/**
 * 日本語入力などの変換中のキー操作かを返す。変換を確定する Enter で入力欄の確定まで起きないようにするため。
 * WebKit では変換の確定直後の keydown で `isComposing` が false になるため、keyCode 229 も見る。
 *
 * @param event キーボードイベント
 * @returns 変換中なら true
 */
export function isImeComposing(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === IME_PROCESS_KEY_CODE;
}
