import { useState } from "react";
import { errorMessage } from "../../lib/ipc";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { Checkbox, Field, Input } from "../../components/ui/field";
import { toast } from "../../components/ui/toast";
import { useConnections } from "../../stores/connections";
import {
  MAX_GROUP_NAME_CHARS,
  arrangement,
  createGroup,
  groupProfiles,
  normalizeGroupName,
} from "./connectionGroups";
import { describeTarget } from "./connectionTarget";

/**
 * 新しいグループを作るダイアログ。名前と入れる接続を選び、選んだ接続をまとめてそのグループへ移して保存する。
 * 空のグループは持てないため、接続を1つ以上選ぶまで作れない。今あるグループと同じ名前も使えない。
 *
 * @param props 閉じるときの処理
 * @returns ダイアログ
 */
export function GroupCreateDialog({ onClose }: { onClose: () => void }) {
  const profiles = useConnections((state) => state.profiles);
  const arrange = useConnections((state) => state.arrange);
  const [name, setName] = useState("");
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const groups = groupProfiles(profiles);
  const groupName = normalizeGroupName(name);
  const nameProblem =
    groupName === null
      ? null
      : [...groupName].length > MAX_GROUP_NAME_CHARS
        ? `グループ名は ${MAX_GROUP_NAME_CHARS} 文字以内にしてください`
        : groups.some((group) => group.name === groupName)
          ? "同じ名前のグループがあります"
          : null;
  const canCreate = groupName !== null && nameProblem === null && selected.size > 0 && !saving;

  /**
   * 接続を選ぶ・選ばないを切り替える。
   *
   * @param id 接続定義の ID
   * @param checked 選ぶなら true
   */
  const toggle = (id: string, checked: boolean) => {
    const next = new Set(selected);
    if (checked) next.add(id);
    else next.delete(id);
    setSelected(next);
  };

  /**
   * 選んだ接続を新しいグループへ移して保存し、閉じる。保存できなければ理由を出して開いたままにする。
   */
  const submit = async () => {
    if (!canCreate || groupName === null) return;
    setSaving(true);
    try {
      await arrange(arrangement(createGroup(groups, groupName, [...selected])));
      toast.success(`グループ「${groupName}」を作りました`);
      onClose();
    } catch (error) {
      toast.error(`グループを作れません\n${errorMessage(error)}`);
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="新しいグループ"
      className="w-[480px]"
      footer={
        <>
          <Button onClick={onClose}>キャンセル</Button>
          <Button variant="primary" disabled={!canCreate} onClick={() => void submit()}>
            作成
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="グループ名">
          <Input
            autoFocus
            value={name}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) void submit();
            }}
          />
          {nameProblem && <p className="text-xs text-danger">{nameProblem}</p>}
        </Field>
        <Field label="入れる接続" hint="グループは接続を1つ以上入れると作られます">
          <div className="flex max-h-72 flex-col overflow-auto border border-border bg-panel p-1">
            {profiles.length === 0 && (
              <p className="p-2 text-xs text-muted">接続がまだありません</p>
            )}
            {profiles.map((profile) => {
              const current = normalizeGroupName(profile.group);
              return (
                <div key={profile.id} className="px-2 py-1 hover:bg-row-hover">
                  <Checkbox
                    checked={selected.has(profile.id)}
                    onChange={(checked) => toggle(profile.id, checked)}
                    label={
                      <span className="flex min-w-0 flex-col">
                        <span>{profile.name}</span>
                        <span className="font-mono text-xs break-all text-muted">
                          {describeTarget(profile)}
                          {current !== null && `（今のグループ: ${current}）`}
                        </span>
                      </span>
                    }
                  />
                </div>
              );
            })}
          </div>
        </Field>
      </div>
    </Dialog>
  );
}
