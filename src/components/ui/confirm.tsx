import { create } from "zustand";
import { Button } from "./button";
import { Dialog } from "./dialog";

interface ConfirmRequest {
  title: string;
  message: string;
  confirmLabel: string;
  danger: boolean;
  resolve: (ok: boolean) => void;
}

interface ConfirmStore {
  request: ConfirmRequest | null;
  set: (request: ConfirmRequest | null) => void;
}

const useConfirmStore = create<ConfirmStore>((set) => ({
  request: null,
  set: (request) => set({ request }),
}));

/**
 * 確認ダイアログを出し、利用者の選択を待つ。
 *
 * @param options 見出し・本文・確定ボタンの文言・危険な操作か
 * @returns 確定なら true
 */
export function confirmDialog(options: {
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
}): Promise<boolean> {
  return new Promise((resolve) => {
    useConfirmStore.getState().request?.resolve(false);
    useConfirmStore.getState().set({
      title: options.title,
      message: options.message,
      confirmLabel: options.confirmLabel ?? "OK",
      danger: options.danger ?? false,
      resolve,
    });
  });
}

/**
 * 確認ダイアログの表示場所。アプリに 1 つだけ置く。
 *
 * @returns 確認ダイアログ
 */
export function ConfirmHost() {
  const request = useConfirmStore((state) => state.request);
  const set = useConfirmStore((state) => state.set);

  /**
   * 選択を返してダイアログを閉じる。
   *
   * @param ok 確定なら true
   */
  const close = (ok: boolean) => {
    request?.resolve(ok);
    set(null);
  };

  return (
    <Dialog
      open={request !== null}
      onOpenChange={(open) => !open && close(false)}
      title={request?.title ?? ""}
      className="w-[440px]"
      footer={
        <>
          <Button onClick={() => close(false)}>キャンセル</Button>
          <Button variant={request?.danger ? "danger" : "primary"} onClick={() => close(true)}>
            {request?.confirmLabel}
          </Button>
        </>
      }
    >
      <p className="text-sm whitespace-pre-wrap">{request?.message}</p>
    </Dialog>
  );
}
