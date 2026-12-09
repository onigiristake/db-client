import { useState } from "react";
import { errorMessage } from "../../lib/ipc";
import { Dialog } from "../../components/ui/dialog";
import { Button } from "../../components/ui/button";
import { Checkbox, Input } from "../../components/ui/field";
import { toast } from "../../components/ui/toast";

/**
 * 主キーのないテーブルで、更新・削除する行を特定する列を選ぶダイアログ。列名で絞り込める。
 * 選んだ列はテーブルの列の順に並べて保存する。「解除」は保存してある列を取り除く。
 *
 * @param props テーブル名・テーブルの列名・保存してある列・閉じるときの処理・保存するときの処理（空の並びは解除）
 * @returns ダイアログ
 */
export function RowKeyDialog({
  table,
  columns,
  initial,
  onClose,
  onSave,
}: {
  table: string;
  columns: readonly string[];
  initial: readonly string[];
  onClose: () => void;
  onSave: (columns: string[]) => Promise<void>;
}) {
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set(initial));
  const [filter, setFilter] = useState("");
  const [saving, setSaving] = useState(false);
  const needle = filter.trim().toLowerCase();
  const visible = needle ? columns.filter((name) => name.toLowerCase().includes(needle)) : columns;
  const ordered = columns.filter((name) => selected.has(name));

  /**
   * 列の選択を切り替える。
   *
   * @param name 列名
   * @param checked 選ぶか
   */
  const toggle = (name: string, checked: boolean) => {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(name);
      else next.delete(name);
      return next;
    });
  };

  /**
   * 列を保存する。失敗したら理由を出し、ダイアログは閉じない。
   *
   * @param next 保存する列（空なら解除）
   */
  const save = async (next: string[]) => {
    setSaving(true);
    try {
      await onSave(next);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`行を特定する列（${table}）`}
      description="主キーがないテーブルで、更新・削除する行を見分ける列を選びます。選んだ列の値が一致する行がちょうど 1 行でない変更は、適用時にすべて取り消します。"
      className="w-[560px]"
      footer={
        <>
          {initial.length > 0 && (
            <Button disabled={saving} onClick={() => void save([])}>
              解除
            </Button>
          )}
          <div className="flex-1" />
          <Button onClick={onClose}>キャンセル</Button>
          <Button
            variant="primary"
            disabled={saving || ordered.length === 0}
            onClick={() => void save(ordered)}
          >
            保存
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2">
        <Input
          autoFocus
          value={filter}
          placeholder="列名で絞り込む"
          aria-label="列名で絞り込む"
          onChange={(event) => setFilter(event.target.value)}
        />
        <div className="text-xs text-muted">
          {ordered.length > 0 ? `選んだ列: ${ordered.join("・")}` : "列を選んでいません"}
        </div>
        <div className="flex max-h-[50vh] flex-col gap-1 overflow-auto border border-border p-2">
          {visible.length === 0 && <div className="text-xs text-muted">一致する列がありません</div>}
          {visible.map((name) => (
            <Checkbox
              key={name}
              checked={selected.has(name)}
              onChange={(checked) => toggle(name, checked)}
              label={<span className="font-mono text-xs">{name}</span>}
            />
          ))}
        </div>
      </div>
    </Dialog>
  );
}
