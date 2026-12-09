import { Dialog } from "../../components/ui/dialog";
import { Button } from "../../components/ui/button";

/**
 * 未適用の変更から作った SQL を見せ、適用するかを確かめるダイアログ。SQL がなければ閉じている。
 *
 * @param props 適用する SQL（閉じているときは null）・適用中か・戻るときの処理・適用するときの処理
 * @returns ダイアログ
 */
export function ChangeReviewDialog({
  preview,
  applying,
  onBack,
  onApply,
}: {
  preview: string[] | null;
  applying: boolean;
  onBack: () => void;
  onApply: () => void;
}) {
  return (
    <Dialog
      open={preview !== null}
      onOpenChange={(open) => !open && onBack()}
      title="変更の確認"
      description="次の SQL を 1 つのトランザクションで実行します。1 文でも対象が 1 行でなければ、すべて取り消します。"
      className="w-[760px]"
      footer={
        <>
          <Button onClick={onBack}>戻る</Button>
          <Button variant="primary" disabled={applying} onClick={onApply}>
            {applying ? "適用中…" : `${preview?.length ?? 0} 件を適用`}
          </Button>
        </>
      }
    >
      <pre className="selectable max-h-[55vh] overflow-auto border border-border bg-panel p-2 font-mono text-xs whitespace-pre-wrap">
        {preview?.map((sql) => `${sql};`).join("\n")}
      </pre>
    </Dialog>
  );
}
