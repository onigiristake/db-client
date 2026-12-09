import { useState } from "react";
import { Plus } from "lucide-react";
import type { AccessProfile, Restrictions } from "../../lib/ipc";
import { cn } from "../../lib/cn";
import { Button } from "../../components/ui/button";
import { Checkbox, Field, Input } from "../../components/ui/field";
import { useConnections } from "../../stores/connections";
import {
  RESTRICTION_ITEMS,
  newAccessProfile,
  profileNameProblem,
  profilesWithProblems,
} from "../profiles/accessProfiles";

/**
 * プロファイルの設定欄。左に一覧と「追加」、右に選んだプロファイルの名前と禁止する機能を出す。
 * 接続が使っているプロファイルは消せない（使っている接続の名前を出す）。名前に問題があれば一覧に「要確認」を出す。
 * 変更は呼び出し側にまとめて渡し、設定の「保存」で保存する。
 *
 * @param props プロファイルの一覧・変更時の処理
 * @returns 設定欄
 */
export function ProfileSettings({
  profiles,
  onChange,
}: {
  profiles: AccessProfile[];
  onChange: (profiles: AccessProfile[]) => void;
}) {
  const connections = useConnections((state) => state.profiles);
  const [selectedId, setSelectedId] = useState<string | null>(profiles[0]?.id ?? null);
  const selected = profiles.find((profile) => profile.id === selectedId) ?? profiles[0] ?? null;
  const problems = profilesWithProblems(profiles);
  const users = selected
    ? connections.filter((connection) => connection.accessProfileId === selected.id)
    : [];
  const nameProblem = selected
    ? profileNameProblem(
        selected.name,
        profiles.filter((profile) => profile.id !== selected.id),
      )
    : null;

  /**
   * 選んでいるプロファイルを書き換える。
   *
   * @param patch 書き換える内容
   */
  const update = (patch: Partial<AccessProfile>) => {
    if (!selected) return;
    onChange(
      profiles.map((profile) => (profile.id === selected.id ? { ...profile, ...patch } : profile)),
    );
  };

  /**
   * 選んでいるプロファイルの、禁止する機能を切り替える。
   *
   * @param key 機能
   * @param denied 禁止するなら true
   */
  const setRestriction = (key: keyof Restrictions, denied: boolean) => {
    if (!selected) return;
    update({ restrictions: { ...selected.restrictions, [key]: denied } });
  };

  /**
   * 新しいプロファイルを足して選ぶ。
   */
  const add = () => {
    const created = newAccessProfile(profiles);
    onChange([...profiles, created]);
    setSelectedId(created.id);
  };

  /**
   * 選んでいるプロファイルを消し、残りの先頭を選ぶ。
   */
  const remove = () => {
    if (!selected) return;
    const rest = profiles.filter((profile) => profile.id !== selected.id);
    onChange(rest);
    setSelectedId(rest[0]?.id ?? null);
  };

  return (
    <div className="flex gap-4">
      <div className="flex w-44 shrink-0 flex-col gap-2">
        <ul
          aria-label="プロファイル"
          className="flex max-h-80 flex-col gap-0.5 overflow-auto border border-border bg-panel p-1"
        >
          {profiles.length === 0 && <li className="p-2 text-xs text-muted">まだありません</li>}
          {profiles.map((profile) => (
            <li key={profile.id}>
              <button
                type="button"
                aria-pressed={profile.id === selected?.id}
                className={cn(
                  "flex w-full items-center gap-1.5 px-2.5 py-1 text-left text-sm",
                  profile.id === selected?.id
                    ? "bg-accent-soft font-semibold"
                    : "hover:bg-row-hover",
                )}
                onClick={() => setSelectedId(profile.id)}
              >
                <span className="min-w-0 flex-1 truncate">
                  {profile.name.trim() || "（名前なし）"}
                </span>
                {problems.has(profile.id) && (
                  <span className="shrink-0 text-xs text-danger">要確認</span>
                )}
              </button>
            </li>
          ))}
        </ul>
        <Button size="sm" onClick={add}>
          <Plus size={14} />
          追加
        </Button>
      </div>
      {selected ? (
        <div className="flex min-w-0 flex-1 flex-col gap-4">
          <Field label="名前">
            <Input
              value={selected.name}
              aria-invalid={nameProblem !== null}
              onChange={(event) => update({ name: event.target.value })}
            />
            {nameProblem && <p className="text-xs text-danger">{nameProblem}</p>}
          </Field>
          <div data-settings-option className="flex flex-col gap-3">
            {RESTRICTION_ITEMS.map((item) => (
              <div key={item.key} className="flex flex-col gap-0.5">
                <Checkbox
                  checked={selected.restrictions[item.key]}
                  onChange={(denied) => setRestriction(item.key, denied)}
                  label={`${item.label}を禁止する`}
                />
                <p className="pl-6 text-xs text-muted">{item.detail}</p>
              </div>
            ))}
            <p className="text-xs text-muted">
              書き込みとスキーマの変更を両方禁止すると、DB
              の読み取り専用モードも使い、判定をすり抜ける SQL も止めます。
            </p>
          </div>
          <div data-settings-option className="flex flex-col gap-1">
            <div>
              <Button size="sm" variant="danger" disabled={users.length > 0} onClick={remove}>
                このプロファイルを削除
              </Button>
            </div>
            {users.length > 0 && (
              <p className="text-xs text-muted">
                接続「{users.map((connection) => connection.name).join("」「")}
                」で使っているため消せません
              </p>
            )}
          </div>
        </div>
      ) : (
        <p className="text-sm text-muted">
          「追加」でプロファイルを作り、接続の編集画面で選ぶと、その接続で使える機能を制限できます。
        </p>
      )}
    </div>
  );
}
