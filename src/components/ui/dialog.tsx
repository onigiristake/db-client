import type { ReactNode } from "react";
import { Dialog as RadixDialog } from "radix-ui";
import { X } from "lucide-react";
import { cn } from "../../lib/cn";
import { TOASTER_ATTRIBUTE } from "./toast";

/**
 * 操作された要素が通知の中にあるかを返す。通知を閉じる操作でダイアログまで閉じないようにするため。
 *
 * @param target 操作された要素
 * @returns 通知の中なら true
 */
function isInsideToaster(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(`[${TOASTER_ATTRIBUTE}]`) !== null;
}

/**
 * 画面中央に出すダイアログ。
 *
 * @param props 開閉状態・見出し・説明・本文・下部のボタン・幅
 * @returns ダイアログ
 */
export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  className,
  dismissible = true,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  className?: string;
  dismissible?: boolean;
}) {
  return (
    <RadixDialog.Root
      open={open}
      onOpenChange={(next) => (dismissible || next) && onOpenChange(next)}
    >
      <RadixDialog.Portal>
        <RadixDialog.Overlay data-ui="dialog-overlay" className="fixed inset-0 z-40 bg-black/25" />
        <RadixDialog.Content
          data-ui="dialog"
          className={cn(
            "ornament fixed top-1/2 left-1/2 z-50 flex max-h-[90vh] w-[560px] max-w-[95vw] -translate-x-1/2 -translate-y-1/2 flex-col text-fg",
            className,
          )}
          onEscapeKeyDown={(event) => !dismissible && event.preventDefault()}
          onInteractOutside={(event) => {
            if (!dismissible || isInsideToaster(event.target)) event.preventDefault();
          }}
        >
          <div
            data-titlebar
            className="flex items-start justify-between gap-4 border-b border-border px-5 py-4"
          >
            <div className="min-w-0">
              <RadixDialog.Title className="text-base font-semibold">{title}</RadixDialog.Title>
              <RadixDialog.Description
                className={cn("mt-1 text-xs text-muted", !description && "sr-only")}
              >
                {description ?? title}
              </RadixDialog.Description>
            </div>
            {dismissible && (
              <RadixDialog.Close className="p-1 text-muted hover:bg-row-hover" aria-label="閉じる">
                <X size={16} />
              </RadixDialog.Close>
            )}
          </div>
          <div data-ui="dialog-body" className="min-h-0 flex-1 overflow-auto px-5 py-4">
            {children}
          </div>
          {footer && (
            <div
              data-dialog-footer
              className="flex justify-end gap-2 border-t border-border px-5 py-3"
            >
              {footer}
            </div>
          )}
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
