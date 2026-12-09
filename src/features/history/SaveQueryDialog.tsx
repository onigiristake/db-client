import { useState } from "react";
import { api, errorMessage } from "../../lib/ipc";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { Checkbox, Field, Input } from "../../components/ui/field";
import { toast } from "../../components/ui/toast";

/**
 * エディタの SQL に名前を付けて保存するダイアログ。
 *
 * @param props 開閉状態・保存する SQL・接続定義の ID・保存後の処理
 * @returns ダイアログ
 */
export function SaveQueryDialog({
  open,
  sql,
  connectionId,
  onClose,
  onSaved,
}: {
  open: boolean;
  sql: string;
  connectionId: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState("");
  const [shared, setShared] = useState(false);
  const [saving, setSaving] = useState(false);

  /**
   * 保存クエリとして保存する。
   */
  const save = async () => {
    setSaving(true);
    try {
      await api.savedQuerySave({
        id: "",
        connectionId: shared ? null : connectionId,
        name: name.trim(),
        sql,
        updatedAt: 0,
      });
      toast.success(`「${name.trim()}」を保存しました`);
      setName("");
      onSaved();
      onClose();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title="クエリを保存"
      className="w-[440px]"
      footer={
        <>
          <Button onClick={onClose}>キャンセル</Button>
          <Button
            variant="primary"
            disabled={saving || !name.trim() || !sql.trim()}
            onClick={() => void save()}
          >
            保存
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <Field label="名前">
          <Input autoFocus value={name} onChange={(event) => setName(event.target.value)} />
        </Field>
        <Checkbox checked={shared} onChange={setShared} label="すべての接続で使う" />
      </div>
    </Dialog>
  );
}
