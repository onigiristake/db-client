import { useEffect, useId, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { FolderOpen } from "lucide-react";
import {
  api,
  errorMessage,
  isCancelled,
  type ConnectionProfile,
  type Driver,
  type SslMode,
} from "../../lib/ipc";
import { cn } from "../../lib/cn";
import { Button } from "../../components/ui/button";
import { Checkbox, Field, Input, Select } from "../../components/ui/field";
import { toast } from "../../components/ui/toast";
import { WindowFrame } from "../../components/ui/windowFrame";
import { useConnections } from "../../stores/connections";
import { useSettings } from "../../stores/settings";
import { DEFAULT_MYSQL_PORT } from "../../lib/defaults";
import { normalizeThemeSpec } from "../../themes/themes";
import { SshHopsEditor } from "./SshHopsEditor";
import { ThemePicker } from "./ThemePicker";
import { groupProfiles, normalizeGroupName } from "./connectionGroups";
import { accessOf, restrictedLabels } from "../profiles/accessProfiles";

type EditorTab = "general" | "ssh" | "theme";

const SQLITE_PORT = 0;
const DEFAULT_PORTS: Record<Driver, number> = {
  mysql: DEFAULT_MYSQL_PORT,
  mariadb: DEFAULT_MYSQL_PORT,
  sqlite: SQLITE_PORT,
};

/**
 * 接続定義の作成・編集の画面。別ウィンドウ（メインの上に重ねるモーダル）の中身として出し、一般・SSH・テーマのタブに分ける。
 * 古い形のテーマ ID は、開いた時点で今の形（色と明暗）に直す。保存したら、メインに出す知らせを渡して閉じる。
 *
 * @param props 編集する接続定義（新規なら ID が空）と閉じるときの処理（保存して閉じるときは、メインに出す知らせを受け取る）
 * @returns 接続の編集の画面
 */
export function ConnectionEditor({
  initial,
  onClose,
}: {
  initial: ConnectionProfile;
  onClose: (notice?: string) => void;
}) {
  const save = useConnections((state) => state.save);
  const profiles = useConnections((state) => state.profiles);
  const groupListId = useId();
  const accessProfiles = useSettings((state) => state.settings.profiles);
  const [profile, setProfile] = useState<ConnectionProfile>(() => ({
    ...initial,
    ...normalizeThemeSpec(initial),
  }));
  const [password, setPassword] = useState("");
  const [passwordDirty, setPasswordDirty] = useState(false);
  const [passwordSaved, setPasswordSaved] = useState(false);
  const [tab, setTab] = useState<EditorTab>("general");
  const [busy, setBusy] = useState<"test" | "save" | null>(null);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const isSqlite = profile.driver === "sqlite";
  const groupNames = groupProfiles(profiles).flatMap((group) =>
    group.name === null ? [] : [group.name],
  );
  const access = accessOf(profile, accessProfiles);
  const deniedLabels = restrictedLabels(access.restrictions);
  const accessProfileMissing =
    !!profile.accessProfileId &&
    !accessProfiles.some((item) => item.id === profile.accessProfileId);

  useEffect(() => {
    if (!initial.id) return;
    api
      .secretStatus(initial.id)
      .then((status) => setPasswordSaved(status.dbPasswordSaved))
      .catch((error) => toast.error(errorMessage(error)));
  }, [initial.id]);

  /**
   * 接続定義の一部を書き換える。
   *
   * @param patch 書き換える項目
   */
  const patch = (patch: Partial<ConnectionProfile>) =>
    setProfile((current) => ({ ...current, ...patch }));

  /**
   * DB の種類を変える。SQLite では SSH を使わないため、ホップを外す。
   *
   * @param driver 新しい種類
   */
  const changeDriver = (driver: Driver) => {
    patch({
      driver,
      port:
        profile.driver === "sqlite" || profile.port === DEFAULT_PORTS[profile.driver]
          ? DEFAULT_PORTS[driver]
          : profile.port,
      sshHops: driver === "sqlite" ? [] : profile.sshHops,
    });
    if (driver === "sqlite" && tab === "ssh") setTab("general");
  };

  /**
   * SQLite のファイルを選ぶ。
   */
  const pickSqliteFile = async () => {
    let path: string | null;
    try {
      path = await open({
        multiple: false,
        directory: false,
        title: "SQLite のファイルを選択",
        filters: [
          { name: "SQLite", extensions: ["db", "sqlite", "sqlite3", "db3"] },
          { name: "すべてのファイル", extensions: ["*"] },
        ],
      });
    } catch (error) {
      toast.error(`ファイルを選択できません: ${errorMessage(error)}`);
      return;
    }
    if (typeof path === "string") {
      patch({ sqlitePath: path, name: profile.name || (path.split(/[\\/]/).pop() ?? "") });
    }
  };

  /**
   * 入力中の内容で接続を試す。
   */
  const test = async () => {
    setBusy("test");
    setTestResult(null);
    try {
      const result = await api.connectionTest(profile, passwordDirty ? password : null);
      setTestResult({
        ok: true,
        message: `接続できました（${result.serverVersion}、${result.elapsedMs} ms）`,
      });
    } catch (error) {
      if (!isCancelled(error)) setTestResult({ ok: false, message: errorMessage(error) });
    } finally {
      setBusy(null);
    }
  };

  /**
   * 接続定義を保存する。パスワードは入力されたときだけ送る。グループ名は前後の空白を除き、空ならグループなしにする。
   */
  const submit = async () => {
    setBusy("save");
    try {
      await save(
        { ...profile, group: normalizeGroupName(profile.group) },
        passwordDirty ? password : null,
      );
      onClose(`「${profile.name}」を保存しました`);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const tabs: { id: EditorTab; label: string; disabled?: boolean }[] = [
    { id: "general", label: "一般" },
    {
      id: "ssh",
      label: `SSH${profile.sshHops.length ? `（${profile.sshHops.length} 段）` : ""}`,
      disabled: isSqlite,
    },
    { id: "theme", label: "テーマ" },
  ];

  return (
    <WindowFrame
      onClose={onClose}
      footer={
        <>
          {testResult && (
            <span
              className={cn(
                "mr-auto self-center text-xs whitespace-pre-wrap",
                testResult.ok ? "text-success" : "text-danger",
              )}
            >
              {testResult.message}
            </span>
          )}
          <Button disabled={busy !== null} onClick={() => void test()}>
            {busy === "test" ? "接続中…" : "接続テスト"}
          </Button>
          <Button onClick={() => onClose()}>キャンセル</Button>
          <Button variant="primary" disabled={busy !== null} onClick={() => void submit()}>
            保存
          </Button>
        </>
      }
    >
      <div data-tabstrip className="mb-4 flex gap-1 border-b border-border">
        {tabs.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-pressed={tab === item.id}
            disabled={item.disabled}
            className={cn(
              "-mb-px border-b-2 px-3 py-1.5 text-sm disabled:opacity-40",
              tab === item.id
                ? "border-accent-text font-semibold"
                : "border-transparent text-muted hover:text-fg",
            )}
            onClick={() => setTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      {tab === "general" && (
        <div className="grid grid-cols-6 gap-3">
          <Field label="接続名" className="col-span-4">
            <Input
              autoFocus
              value={profile.name}
              onChange={(event) => patch({ name: event.target.value })}
            />
          </Field>
          <Field label="種類" className="col-span-2">
            <Select
              value={profile.driver}
              onChange={(event) => changeDriver(event.target.value as Driver)}
            >
              <option value="mysql">MySQL</option>
              <option value="mariadb">MariaDB</option>
              <option value="sqlite">SQLite</option>
            </Select>
          </Field>
          <Field label="グループ" className="col-span-6" hint="空ならグループなし">
            <Input
              list={groupListId}
              value={profile.group ?? ""}
              onChange={(event) => patch({ group: event.target.value })}
            />
            <datalist id={groupListId}>
              {groupNames.map((name) => (
                <option key={name} value={name} />
              ))}
            </datalist>
          </Field>
          <Field
            label="プロファイル"
            className="col-span-6"
            hint={
              deniedLabels.length > 0
                ? `禁止: ${deniedLabels.join("・")}`
                : "使える機能に制限はありません（プロファイルは設定で作れます）"
            }
          >
            <Select
              value={profile.accessProfileId ?? ""}
              onChange={(event) => patch({ accessProfileId: event.target.value || null })}
            >
              <option value="">なし（制限なし）</option>
              {accessProfiles.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
              {accessProfileMissing && (
                <option value={profile.accessProfileId ?? ""}>{access.profileName}</option>
              )}
            </Select>
          </Field>
          {isSqlite ? (
            <Field
              label="ファイル"
              className="col-span-6"
              hint="既存のファイルを開きます（新しいファイルは作りません）"
            >
              <div className="flex gap-1">
                <Input
                  value={profile.sqlitePath ?? ""}
                  onChange={(event) => patch({ sqlitePath: event.target.value })}
                />
                <Button size="icon" title="選択" onClick={() => void pickSqliteFile()}>
                  <FolderOpen size={14} />
                </Button>
              </div>
            </Field>
          ) : (
            <>
              <Field
                label="ホスト"
                className="col-span-4"
                hint={
                  profile.sshHops.length > 0
                    ? "SSH を使うため、最後の踏み台から見たアドレスを入力します"
                    : undefined
                }
              >
                <Input
                  value={profile.host}
                  onChange={(event) => patch({ host: event.target.value })}
                />
              </Field>
              <Field label="ポート" className="col-span-2">
                <Input
                  type="number"
                  value={profile.port}
                  onChange={(event) => patch({ port: Number(event.target.value) || 0 })}
                />
              </Field>
              <Field label="ユーザー" className="col-span-3">
                <Input
                  value={profile.username}
                  onChange={(event) => patch({ username: event.target.value })}
                />
              </Field>
              <Field label="パスワード" className="col-span-3">
                <Input
                  type="password"
                  value={password}
                  placeholder={passwordSaved ? "保存済み（変更するときだけ入力）" : ""}
                  onChange={(event) => {
                    setPassword(event.target.value);
                    setPasswordDirty(true);
                  }}
                />
              </Field>
              <div className="col-span-6 -mt-1">
                <Checkbox
                  checked={profile.savePassword}
                  onChange={(checked) => patch({ savePassword: checked })}
                  label="パスワードを OS のキーチェーンに保存する（保存しない場合は接続のたびに入力）"
                />
              </div>
              <Field label="既定の DB（任意）" className="col-span-3">
                <Input
                  value={profile.database ?? ""}
                  onChange={(event) => patch({ database: event.target.value || null })}
                />
              </Field>
              <Field
                label="SSL"
                className="col-span-3"
                hint={
                  profile.sshHops.length === 0 && profile.sslMode === "disabled"
                    ? "SSH を使わない直結では SSL の利用を勧めます"
                    : undefined
                }
              >
                <Select
                  value={profile.sslMode}
                  onChange={(event) => patch({ sslMode: event.target.value as SslMode })}
                >
                  <option value="disabled">使わない</option>
                  <option value="verify">使う（証明書を検証）</option>
                  <option value="noVerify">使う（証明書を検証しない）</option>
                </Select>
              </Field>
            </>
          )}
        </div>
      )}

      {tab === "ssh" && !isSqlite && (
        <SshHopsEditor hops={profile.sshHops} onChange={(sshHops) => patch({ sshHops })} />
      )}

      {tab === "theme" && (
        <div className="flex flex-col gap-2">
          <p className="text-xs text-muted">
            この接続を開いている間、画面全体がこのテーマになります。
          </p>
          <ThemePicker
            value={normalizeThemeSpec(profile)}
            previewName={profile.name}
            onChange={(theme) => patch(theme)}
          />
        </div>
      )}
    </WindowFrame>
  );
}
