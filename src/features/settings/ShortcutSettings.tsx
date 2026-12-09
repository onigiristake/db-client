import { useEffect } from "react";
import { Button } from "../../components/ui/button";
import {
  DEFAULT_SHORTCUTS,
  SHORTCUT_ACTIONS,
  formatShortcut,
  shortcutFromEvent,
  shortcutProblems,
  type ResolvedShortcuts,
  type ShortcutAction,
} from "../../app/shortcutKeys";

const RECORDING_LABEL = "キーを押してください…";
const UNASSIGN_KEYS = new Set(["Backspace", "Delete"]);
const ACTION_ATTRIBUTE = "data-shortcut-action";

/**
 * ショートカットの設定欄。操作ごとのボタンを押してから、割り当てるキーを押すと登録する。
 * Backspace／Delete で「なし」にし、Esc・Tab・ほかの場所を押すと登録をやめる。重なりなどの問題は操作ごとに赤字で出す。
 * macOS の WebKit はクリックしたボタンにフォーカスを移さないため、記録中のキーはボタンではなくウィンドウ全体で
 * 先に受け取る（ダイアログを Esc で閉じる処理や、画面全体のショートカットより前に受け取る）。
 *
 * @param props 操作ごとのキー・変更時の処理・記録中の操作・記録中の操作が変わったときの処理・OS の種類
 * @returns 設定欄
 */
export function ShortcutSettings({
  shortcuts,
  onChange,
  recording,
  onRecordingChange,
  platform,
}: {
  shortcuts: ResolvedShortcuts;
  onChange: (shortcuts: ResolvedShortcuts) => void;
  recording: ShortcutAction | null;
  onRecordingChange: (action: ShortcutAction | null) => void;
  platform: string | null;
}) {
  const problems = shortcutProblems(shortcuts, platform);

  useEffect(() => {
    if (recording === null) return;
    const action = recording;
    /**
     * 記録中の操作に、押したキーを登録する。修飾キーだけのときは次のキーを待つ。
     * Tab（Shift の有無を問わない）はフォーカスの移動に任せて記録をやめる。
     *
     * @param event キー操作
     */
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      const noCommand = !event.metaKey && !event.ctrlKey && !event.altKey;
      const plain = noCommand && !event.shiftKey;
      if (noCommand && event.key === "Tab") {
        onRecordingChange(null);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (plain && event.key === "Escape") {
        onRecordingChange(null);
        return;
      }
      if (plain && UNASSIGN_KEYS.has(event.key)) {
        onChange({ ...shortcuts, [action]: null });
        onRecordingChange(null);
        return;
      }
      const shortcut = shortcutFromEvent(event, platform);
      if (shortcut === null) return;
      onChange({ ...shortcuts, [action]: shortcut });
      onRecordingChange(null);
    };
    /**
     * 記録中のボタンの外を押したら、記録をやめる。
     *
     * @param event ポインタの操作
     */
    const onPointerDown = (event: PointerEvent) => {
      const inside =
        event.target instanceof Element &&
        event.target.closest(`[${ACTION_ATTRIBUTE}="${action}"]`) !== null;
      if (!inside) onRecordingChange(null);
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [recording, shortcuts, onChange, onRecordingChange, platform]);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-1.5">
        {SHORTCUT_ACTIONS.map(({ id, label }) => (
          <div key={id} className="flex flex-col gap-0.5">
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 text-sm">{label}</span>
              <Button
                size="sm"
                className="w-40 justify-center"
                aria-label={`${label}のキー`}
                aria-pressed={recording === id}
                data-shortcut-action={id}
                onClick={(event) => {
                  event.currentTarget.focus();
                  onRecordingChange(recording === id ? null : id);
                }}
              >
                {recording === id ? RECORDING_LABEL : formatShortcut(shortcuts[id], platform)}
              </Button>
            </div>
            {problems[id] && <p className="text-right text-xs text-danger">{problems[id]}</p>}
          </div>
        ))}
      </div>
      <div className="flex items-center gap-2">
        <p className="min-w-0 flex-1 text-xs text-muted">
          ボタンを押してから、割り当てるキーを押します。Backspace で「なし」、Esc でやめます。
        </p>
        <Button size="sm" variant="ghost" onClick={() => onChange({ ...DEFAULT_SHORTCUTS })}>
          既定に戻す
        </Button>
      </div>
    </div>
  );
}
