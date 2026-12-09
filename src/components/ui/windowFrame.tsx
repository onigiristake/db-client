import { useEffect, type ReactNode } from "react";
import { cn } from "../../lib/cn";

const OPEN_DIALOG_SELECTOR = '[role="dialog"], [role="alertdialog"]';

/**
 * 別ウィンドウ（設定・接続の編集）の中身の枠。ウィンドウいっぱいに本文（はみ出す分はスクロール）と下部のボタンを並べる。
 * 題名はウィンドウのタイトルバーに出すので、ここには出さない。閉じてよいときは Esc で閉じる
 * （中で開いたダイアログが Esc を受け取るときは閉じない）。
 *
 * @param props 本文・下部のボタン・閉じるときの処理・Esc で閉じてよいか・本文の追加のクラス
 * @returns 枠
 */
export function WindowFrame({
  children,
  footer,
  onClose,
  dismissible = true,
  className,
}: {
  children?: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
  dismissible?: boolean;
  className?: string;
}) {
  useEffect(() => {
    if (!dismissible) return;
    /**
     * Esc で閉じる。入力の変換中・ほかで処理済み・中のダイアログが開いているときは何もしない。
     *
     * @param event キー操作
     */
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      if (document.querySelector(OPEN_DIALOG_SELECTOR) !== null) return;
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [dismissible, onClose]);

  return (
    <div data-ui="window-frame" className="flex h-full flex-col text-fg">
      <div
        data-ui="dialog-body"
        className={cn("min-h-0 flex-1 overflow-auto px-5 py-4", className)}
      >
        {children}
      </div>
      {footer && (
        <div data-dialog-footer className="flex justify-end gap-2 border-t border-border px-5 py-3">
          {footer}
        </div>
      )}
    </div>
  );
}
