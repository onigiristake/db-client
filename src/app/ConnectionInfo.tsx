import { useState, type ReactNode } from "react";
import { errorMessage } from "../lib/ipc";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { confirmDialog } from "../components/ui/confirm";
import { toast } from "../components/ui/toast";
import { useConnections } from "../stores/connections";
import { useSettings } from "../stores/settings";
import { useWorkspaces, type Workspace } from "../stores/workspaces";
import { DRIVER_LABELS } from "../features/connections/connectionTarget";
import { accessOf } from "../features/profiles/accessProfiles";

const SECTION_CLASSES = "flex flex-col gap-1 border border-border px-3 py-2";

/**
 * 接続情報の 1 行。ラベルを右揃えにし、値は長ければ末尾を省略する。
 *
 * @param props ラベル・値・値の全体を出すツールチップ（省略可）
 * @returns 1 行
 */
function InfoRow({
  label,
  title,
  children,
}: {
  label: string;
  title?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex items-center gap-3">
      <dt className="w-14 shrink-0 text-right text-muted">{label}:</dt>
      <dd className="min-w-0 flex-1 truncate" title={title}>
        {children}
      </dd>
    </div>
  );
}

/**
 * 開いている接続の情報。上の区切りに接続名（Server）と接続先のホスト（SQLite はファイルのパス）、
 * 下の区切りに種類とサーバーのバージョン（Driver）・今の DB・ユーザー名を出す。
 * MySQL・MariaDB では DB を選んで切り替えられる（スキーマツリーとエディタの今の DB もいっしょに切り替わる）。
 * SQLite では DB とユーザー名の行を出さない。
 * 接続のプロファイルがテーブルデータの編集を禁止していれば、3 つ目の区切りで、この接続の間だけ編集を許可できる
 * （確認してから許可する。接続を閉じるか再接続すると元に戻る。ほかの制限は変えない）。許可中は［元に戻す］ですぐ戻せる。
 *
 * @param props ワークスペース
 * @returns 接続情報
 */
export function ConnectionInfo({ workspace }: { workspace: Workspace }) {
  const changeDatabase = useWorkspaces((state) => state.changeDatabase);
  const setDataEditUnlocked = useWorkspaces((state) => state.setDataEditUnlocked);
  const savedConnection = useConnections((state) =>
    state.profiles.find((profile) => profile.id === workspace.connection.id),
  );
  const accessProfiles = useSettings((state) => state.settings.profiles);
  const [switchingEdit, setSwitchingEdit] = useState(false);
  const { connection, session, dataEditUnlocked } = workspace;
  const access = accessOf(savedConnection ?? connection, accessProfiles);
  const mysql = session.dialect === "mysql";
  const host = connection.driver === "sqlite" ? (connection.sqlitePath ?? "") : connection.host;
  const driver = [DRIVER_LABELS[connection.driver], session.serverVersion]
    .filter(Boolean)
    .join(" ");

  /**
   * 今の DB を切り替える（履歴には残さない）。失敗したら理由を出す。
   *
   * @param database 切り替え先の DB 名
   */
  const switchDatabase = async (database: string) => {
    try {
      await changeDatabase(workspace.id, database);
    } catch (error) {
      toast.error(`DB を切り替えられません: ${errorMessage(error)}`);
    }
  };

  /**
   * この接続の間だけ、テーブルデータの編集を許可する・元に戻す。許可するときは確認する。失敗したら理由を出す。
   *
   * @param unlock 許可するか
   */
  const switchDataEdit = async (unlock: boolean) => {
    if (unlock) {
      const ok = await confirmDialog({
        title: "テーブルデータの編集を一時的に許可",
        message: `「${connection.name}」で、テーブルのタブとクエリ結果のセル編集・行の追加・削除・複製を許可します。接続を閉じるか再接続すると元に戻ります。プロファイルのほかの制限はそのままです。`,
        confirmLabel: "許可する",
        danger: true,
      });
      if (!ok) return;
    }
    setSwitchingEdit(true);
    try {
      await setDataEditUnlocked(workspace.id, unlock);
    } catch (error) {
      toast.error(`編集の許可を切り替えられません: ${errorMessage(error)}`);
    } finally {
      setSwitchingEdit(false);
    }
  };

  return (
    <div className="flex w-80 flex-col gap-2 text-xs">
      <dl className={SECTION_CLASSES}>
        <InfoRow label="Server" title={connection.name}>
          {connection.name}
        </InfoRow>
        <InfoRow label="Host" title={host}>
          {host}
        </InfoRow>
      </dl>
      <dl className={SECTION_CLASSES}>
        <InfoRow label="Driver">{driver}</InfoRow>
        {mysql && (
          <InfoRow label="DB">
            <select
              aria-label="データベース"
              className="w-full cursor-pointer appearance-none truncate bg-transparent"
              value={workspace.currentDatabase ?? ""}
              onChange={(event) => event.target.value && void switchDatabase(event.target.value)}
            >
              <option value="">（DB を選択）</option>
              {workspace.databases.map((database) => (
                <option key={database} value={database}>
                  {database}
                </option>
              ))}
            </select>
          </InfoRow>
        )}
        {mysql && <InfoRow label="User">{connection.username}</InfoRow>}
      </dl>
      {(access.restrictions.dataEdit || dataEditUnlocked) && (
        <dl data-ui="data-edit-unlock" className={SECTION_CLASSES}>
          <div className="flex items-center gap-3">
            <dt className="w-14 shrink-0 text-right text-muted">編集:</dt>
            <dd className="flex min-w-0 flex-1 items-center gap-2">
              <span
                className={cn(
                  "min-w-0 flex-1 truncate",
                  dataEditUnlocked && "font-semibold text-warning",
                )}
                title={
                  dataEditUnlocked
                    ? "接続を閉じるか再接続すると元に戻ります"
                    : `プロファイル「${access.profileName ?? ""}」で禁止しています`
                }
              >
                {dataEditUnlocked ? "一時的に許可中" : `禁止（${access.profileName ?? ""}）`}
              </span>
              <Button
                size="sm"
                className="shrink-0"
                title={dataEditUnlocked ? "適用していない編集は破棄されます" : undefined}
                disabled={switchingEdit || workspace.lost}
                onClick={() => void switchDataEdit(!dataEditUnlocked)}
              >
                {dataEditUnlocked ? "元に戻す" : "一時的に許可"}
              </Button>
            </dd>
          </div>
        </dl>
      )}
    </div>
  );
}
