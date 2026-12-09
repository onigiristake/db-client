import { MACOS_PLATFORM } from "../stores/appearance";

export interface ModifierKeys {
  metaKey: boolean;
  ctrlKey: boolean;
}

/**
 * OS の主な修飾キー（macOS は ⌘、それ以外は Ctrl）だけが押されているかを返す。⌘ と Ctrl を両方押しているときは false。
 *
 * @param event 押されている修飾キー
 * @param platform OS の種類（`app_info` の platform）
 * @returns 主な修飾キーが押されていれば true
 */
export function isPrimaryModifier(event: ModifierKeys, platform: string | null): boolean {
  return platform === MACOS_PLATFORM
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
}
