import { useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { api, errorMessage, type ExportFormat } from "../../lib/ipc";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { Checkbox, Field, Input } from "../../components/ui/field";
import { toast } from "../../components/ui/toast";
import { cn } from "../../lib/cn";
import { newId } from "../../lib/id";
import { useSettings } from "../../stores/settings";
import { DatabaseExportDialog } from "./DatabaseExportDialog";
import { defaultExcludeGenerated, exportFileName } from "./exportDefaults";
import { dumpUnavailableReason, offersDump, type DumpConnection } from "./dumpSupport";

export type ExportTarget =
  | { kind: "query"; sessionId: string; sql: string }
  | { kind: "table"; sessionId: string; database: string; table: string; isView: boolean }
  | { kind: "database"; sessionId: string; database: string; tables?: string[] };

const QUERY_FILE_SUBJECT = "query";

type TableExportFormat = ExportFormat | "dump";

const FORMATS: { id: TableExportFormat; label: string; extension: string }[] = [
  { id: "csv", label: "CSV", extension: "csv" },
  { id: "json", label: "JSON", extension: "json" },
  { id: "sql", label: "SQL（INSERT 文）", extension: "sql" },
  { id: "dump", label: "Dump", extension: "sql" },
];

/**
 * クエリ結果・テーブル・DB を書き出すダイアログ。保存先は OS の保存ダイアログで選ぶ。DB のときは専用のダイアログに任せる。
 * MySQL・MariaDB のテーブルでは、PC の mysqldump で書き出す「Dump」も選べる（使えない接続・設定では理由を出す）。
 *
 * 既定のファイル名は「接続名_テーブル名_日時」（クエリ結果は「接続名_query_日時」）にする。
 *
 * @param props 書き出す対象・接続名（ファイル名に使う）・接続定義の種類と SSL の設定（Dump を使えるかの判断に使う）・
 *   閉じるときの処理
 * @returns ダイアログ
 */
export function ExportDialog({
  target,
  connectionName,
  connection,
  onClose,
}: {
  target: ExportTarget | null;
  connectionName: string;
  connection: DumpConnection;
  onClose: () => void;
}) {
  const [format, setFormat] = useState<TableExportFormat>("csv");
  const [tableName, setTableName] = useState("");
  const [includeDdl, setIncludeDdl] = useState(true);
  const [dropIfExists, setDropIfExists] = useState(false);
  const [includeTriggers, setIncludeTriggers] = useState(true);
  const [extraArgs, setExtraArgs] = useState("");
  const [excludeChoice, setExcludeChoice] = useState<boolean | null>(null);
  const [running, setRunning] = useState(false);
  const mysqldumpPath = useSettings((state) => state.settings.mysqldumpPath);

  const isView = target?.kind === "table" && target.isView;
  const dumpOffered = target?.kind === "table" && !isView && offersDump(connection);
  const formats = FORMATS.filter(
    (item) => !(isView && item.id === "sql") && (item.id !== "dump" || dumpOffered),
  );
  const activeFormat = formats.some((item) => item.id === format) ? format : formats[0]!.id;
  const isDump = activeFormat === "dump";
  const excludeGenerated =
    activeFormat === "dump" ? false : (excludeChoice ?? defaultExcludeGenerated(activeFormat));
  const dumpBlocker = isDump ? dumpUnavailableReason(connection, mysqldumpPath) : null;

  if (target?.kind === "database") {
    return (
      <DatabaseExportDialog
        key={`${target.sessionId}:${target.database}`}
        sessionId={target.sessionId}
        connectionName={connectionName}
        connection={connection}
        database={target.database}
        preselected={target.tables}
        onClose={onClose}
      />
    );
  }

  /**
   * 保存先を選んで書き出す。Dump のときは PC の mysqldump でテーブルを書き出す。
   */
  const run = async () => {
    if (!target) return;
    const meta = formats.find((f) => f.id === activeFormat)!;
    setRunning(true);
    try {
      const path = await save({
        defaultPath: `${exportFileName(
          connectionName,
          target.kind === "table" ? target.table : QUERY_FILE_SUBJECT,
          new Date(),
        )}.${meta.extension}`,
        filters: [{ name: meta.label, extensions: [meta.extension] }],
      });
      if (!path) return;
      if (activeFormat === "dump") {
        if (target.kind !== "table") return;
        const summary = await api.exportMysqldump(target.sessionId, target.database, {
          path,
          objects: [target.table],
          includeDdl,
          dropIfExists: includeDdl && dropIfExists,
          includeTriggers,
          includeRoutines: false,
          extraArgs,
          exportId: newId(),
        });
        toast.success(`テーブル ${target.table} を書き出しました: ${summary.path}`);
        onClose();
        return;
      }
      const options = {
        format: activeFormat,
        path,
        tableName: target.kind === "query" && tableName.trim() ? tableName.trim() : null,
        includeDdl: target.kind === "table" && activeFormat === "sql" && includeDdl,
        excludeGenerated: target.kind === "table" && !isView ? excludeGenerated : null,
      };
      const summary =
        target.kind === "query"
          ? await api.exportQuery(target.sessionId, target.sql, options)
          : await api.exportTable(target.sessionId, target.database, target.table, options);
      toast.success(`${summary.rows.toLocaleString()} 行を書き出しました: ${summary.path}`);
      onClose();
    } catch (error) {
      toast.error(`書き出しに失敗しました: ${errorMessage(error)}`);
    } finally {
      setRunning(false);
    }
  };

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => !open && onClose()}
      title="エクスポート"
      description={
        target?.kind === "table"
          ? `テーブル ${target.database}.${target.table} の全行を書き出します`
          : "エディタと同じ接続でクエリをもう一度実行し、結果の全行を書き出します（画面の取得上限は適用しません。読み取りの SQL のみ）"
      }
      className="w-[480px]"
      footer={
        <>
          <Button onClick={onClose}>キャンセル</Button>
          <Button
            variant="primary"
            disabled={running || dumpBlocker !== null}
            onClick={() => void run()}
          >
            {running ? "書き出し中…" : "保存先を選んで書き出す"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="形式">
          <div role="group" data-tabstrip className="flex gap-2">
            {formats.map((item) => (
              <button
                key={item.id}
                type="button"
                aria-pressed={activeFormat === item.id}
                className={cn(
                  "border px-3.5 py-1.5 text-sm",
                  activeFormat === item.id
                    ? "border-accent-text bg-accent-soft font-semibold"
                    : "border-border hover:bg-row-hover",
                )}
                onClick={() => {
                  setFormat(item.id);
                  setExcludeChoice(null);
                }}
              >
                {item.label}
              </button>
            ))}
          </div>
        </Field>
        {activeFormat === "sql" && target?.kind === "query" && (
          <Field label="INSERT 先のテーブル名" hint="空欄なら exported になります">
            <Input
              value={tableName}
              onChange={(event) => setTableName(event.target.value)}
              placeholder="exported"
            />
          </Field>
        )}
        {activeFormat === "sql" && target?.kind === "table" && (
          <Checkbox
            checked={includeDdl}
            onChange={setIncludeDdl}
            label="CREATE TABLE 文を先頭に付ける"
          />
        )}
        {isDump && (
          <>
            <Checkbox
              checked={includeDdl}
              onChange={setIncludeDdl}
              label="構造（CREATE TABLE 文）を含める"
            />
            <Checkbox
              checked={includeDdl && dropIfExists}
              disabled={!includeDdl}
              onChange={setDropIfExists}
              label="DROP TABLE IF EXISTS を付ける"
            />
            <Checkbox
              checked={includeTriggers}
              onChange={setIncludeTriggers}
              label="トリガーを含める"
            />
            <Field
              label="追加の引数"
              hint="mysqldump に渡す引数を --名前=値 の形で、空白で区切って書きます（例: --skip-extended-insert）。接続先・認証・SSL・出力先にかかわる引数は使えません。"
            >
              <Input value={extraArgs} onChange={(event) => setExtraArgs(event.target.value)} />
            </Field>
            <p className="text-xs text-muted">
              PC の mysqldump（設定で指定したもの）で書き出します。一貫性のため --single-transaction
              などを自動で付けます。
            </p>
          </>
        )}
        {dumpBlocker && <p className="text-xs text-danger">{dumpBlocker}</p>}
        {target?.kind === "table" && !isView && !isDump && (
          <Checkbox
            checked={excludeGenerated}
            onChange={setExcludeChoice}
            label="生成列を除外する"
          />
        )}
        {target?.kind === "table" && !isView && activeFormat === "sql" && !excludeGenerated && (
          <p className="text-xs text-warning">
            生成列には値を INSERT できないため、この SQL を流し込むとエラーになります。
          </p>
        )}
        {isView && (
          <p className="text-xs text-muted">
            ビューは INSERT できないため、SQL 形式では書き出せません。
          </p>
        )}
        {activeFormat === "csv" && (
          <p className="text-xs text-muted">
            Excel で開けるよう、UTF-8（BOM 付き）で保存します。NULL は空欄になります。
          </p>
        )}
      </div>
    </Dialog>
  );
}
