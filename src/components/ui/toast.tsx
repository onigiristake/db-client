import { create } from "zustand";
import { X } from "lucide-react";
import { cn } from "../../lib/cn";
import { newId } from "../../lib/id";

type ToastKind = "info" | "success" | "error";

interface Toast {
  id: string;
  kind: ToastKind;
  message: string;
}

interface ToastStore {
  toasts: Toast[];
  push: (kind: ToastKind, message: string) => void;
  dismiss: (id: string) => void;
}

const AUTO_DISMISS_MS = 5_000;
export const TOASTER_ATTRIBUTE = "data-toaster";

const useToastStore = create<ToastStore>((set, get) => ({
  toasts: [],
  push: (kind, message) => {
    const id = newId();
    set({ toasts: [...get().toasts, { id, kind, message }] });
    if (kind !== "error") {
      setTimeout(() => get().dismiss(id), AUTO_DISMISS_MS);
    }
  },
  dismiss: (id) => set({ toasts: get().toasts.filter((toast) => toast.id !== id) }),
}));

export const toast = {
  /**
   * 情報の通知を出す。
   *
   * @param message 本文
   */
  info: (message: string) => useToastStore.getState().push("info", message),
  /**
   * 成功の通知を出す。
   *
   * @param message 本文
   */
  success: (message: string) => useToastStore.getState().push("success", message),
  /**
   * エラーの通知を出す。エラーは自動では消さない。
   *
   * @param message 本文
   */
  error: (message: string) => useToastStore.getState().push("error", message),
};

/**
 * 画面右下に通知を並べて表示する。
 *
 * @returns 通知の一覧
 */
export function Toaster() {
  const toasts = useToastStore((state) => state.toasts);
  const dismiss = useToastStore((state) => state.dismiss);
  return (
    <div
      {...{ [TOASTER_ATTRIBUTE]: "" }}
      className="pointer-events-none fixed right-4 bottom-4 z-[60] flex w-[380px] flex-col gap-2"
    >
      {toasts.map((item) => (
        <div
          key={item.id}
          role={item.kind === "error" ? "alert" : "status"}
          data-ui="toast"
          data-kind={item.kind}
          className={cn(
            "ornament selectable pointer-events-auto flex items-start gap-2 px-3.5 py-2.5 text-sm whitespace-pre-wrap",
            item.kind === "error" && "text-danger outline -outline-offset-1 outline-danger",
            item.kind === "success" && "outline -outline-offset-1 outline-success",
          )}
        >
          <span className="min-w-0 flex-1 break-words">{item.message}</span>
          <button
            type="button"
            className="p-0.5 text-muted hover:bg-row-hover"
            aria-label="閉じる"
            onClick={() => dismiss(item.id)}
          >
            <X size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}
