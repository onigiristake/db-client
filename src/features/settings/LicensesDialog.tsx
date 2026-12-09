import { useEffect, useState } from "react";
import { errorMessage } from "../../lib/ipc";
import { Dialog } from "../../components/ui/dialog";

/**
 * サードパーティのライセンスの一覧（`THIRD_PARTY_LICENSES.txt`）を出すダイアログ。
 * 一覧は大きいので、開いたときに別のファイルとして読み込む。
 *
 * @param props 閉じるときの処理
 * @returns ダイアログ
 */
export function LicensesDialog({ onClose }: { onClose: () => void }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    import("../../../THIRD_PARTY_LICENSES.txt?raw")
      .then((module) => !cancelled && setText(module.default))
      .catch((reason) => !cancelled && setError(errorMessage(reason)));
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="サードパーティのライセンス"
      description="このアプリが使っているオープンソースのソフトウェアと、その著作権表示・ライセンスの本文です。"
      className="w-[720px]"
    >
      {error ? (
        <p className="text-xs text-danger">ライセンスの一覧を読み込めません: {error}</p>
      ) : (
        <pre
          aria-label="サードパーティのライセンス"
          className="selectable h-[60vh] overflow-auto border border-border bg-panel p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap"
        >
          {text ?? "読み込み中…"}
        </pre>
      )}
    </Dialog>
  );
}
