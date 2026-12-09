import { useEffect, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { Eye, Table2 } from "lucide-react";
import {
  api,
  errorMessage,
  isCancelled,
  onExportProgress,
  type ExportFormat,
  type TableInfo,
} from "../../lib/ipc";
import { cn } from "../../lib/cn";
import { newId } from "../../lib/id";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { Checkbox, Field, Input } from "../../components/ui/field";
import { toast } from "../../components/ui/toast";
import { useSettings } from "../../stores/settings";
import { defaultExcludeGenerated, exportFileName } from "./exportDefaults";
import { dumpUnavailableReason, offersDump, type DumpConnection } from "./dumpSupport";

type DatabaseExportFormat = ExportFormat | "dump";

const FORMATS: {
  id: DatabaseExportFormat;
  label: string;
  extension: string;
  filterName: string;
}[] = [
  { id: "sql", label: "SQL", extension: "sql", filterName: "SQL" },
  { id: "json", label: "JSON", extension: "json", filterName: "JSON" },
  { id: "csv", label: "CSV（ZIP）", extension: "zip", filterName: "ZIP" },
  { id: "dump", label: "Dump", extension: "sql", filterName: "SQL" },
];
const PERCENT = 100;

interface Running {
  exportId: string;
  done: number;
  total: number;
  name: string;
}

/**
 * テーブル → ビューの順（それぞれ名前順）に並べる。書き出しの順と同じにする。
 *
 * @param objects テーブル・ビューの一覧
 * @returns 並べ替えた一覧
 */
function sortObjects(objects: TableInfo[]): TableInfo[] {
  return [...objects].sort((a, b) =>
    a.kind === b.kind
      ? a.name < b.name
        ? -1
        : a.name > b.name
          ? 1
          : 0
      : a.kind === "table"
        ? -1
        : 1,
  );
}

/**
 * DB を、選んだテーブル・ビューごと 1 つのファイルに書き出すダイアログ。書き出し中は進み具合を示し、中止できる。
 * MySQL・MariaDB の接続では、PC の mysqldump で書き出す「Dump」も選べる（使えない接続・設定では理由を出す）。
 * 既定のファイル名は「接続名_日時」、1 つだけ選んだときは「接続名_テーブル名_日時」にする。
 * 最初に選んでおくテーブル・ビューを指定でき、指定がなければ全部を選んでおく。
 *
 * @param props セッション ID・接続名（ファイル名に使う）・接続定義の種類と SSL の設定（Dump を使えるかの判断に使う）・
 *   DB 名・最初に選んでおくテーブル・ビューの名前（省略可）・閉じるときの処理
 * @returns ダイアログ
 */
export function DatabaseExportDialog({
  sessionId,
  connectionName,
  connection,
  database,
  preselected,
  onClose,
}: {
  sessionId: string;
  connectionName: string;
  connection: DumpConnection;
  database: string;
  preselected?: readonly string[];
  onClose: () => void;
}) {
  const [objects, setObjects] = useState<TableInfo[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [format, setFormat] = useState<DatabaseExportFormat>("sql");
  const [includeDdl, setIncludeDdl] = useState(true);
  const [dropIfExists, setDropIfExists] = useState(false);
  const [includeTriggers, setIncludeTriggers] = useState(true);
  const [includeRoutines, setIncludeRoutines] = useState(false);
  const [extraArgs, setExtraArgs] = useState("");
  const [excludeChoice, setExcludeChoice] = useState<boolean | null>(null);
  const [running, setRunning] = useState<Running | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const mysqldumpPath = useSettings((state) => state.settings.mysqldumpPath);

  const formats = offersDump(connection) ? FORMATS : FORMATS.filter((item) => item.id !== "dump");
  const excludeGenerated =
    format === "dump" ? false : (excludeChoice ?? defaultExcludeGenerated(format));
  const isSql = format === "sql";
  const isDump = format === "dump";
  const writesSql = isSql || isDump;
  const dumpBlocker = isDump ? dumpUnavailableReason(connection, mysqldumpPath) : null;
  const selectedViews = (objects ?? []).filter(
    (object) => object.kind === "view" && selected.has(object.name),
  ).length;

  useEffect(() => {
    let cancelled = false;
    api
      .schemaTables(sessionId, database)
      .then((list) => {
        if (cancelled) return;
        const sorted = sortObjects(list);
        setObjects(sorted);
        setSelected(
          new Set(
            sorted
              .map((object) => object.name)
              .filter((name) => !preselected || preselected.includes(name)),
          ),
        );
      })
      .catch((error) => !cancelled && setLoadError(errorMessage(error)));
    return () => {
      cancelled = true;
    };
  }, [sessionId, database, preselected]);

  /**
   * 形式を切り替える。生成列の扱いは新しい形式の既定に戻す。
   *
   * @param next 新しい形式
   */
  const changeFormat = (next: DatabaseExportFormat) => {
    setFormat(next);
    setExcludeChoice(null);
  };

  /**
   * 1 つのテーブル・ビューの選択を切り替える。
   *
   * @param name テーブル名
   * @param checked 選ぶなら true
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
   * 保存先を選んで書き出す。進み具合の通知を先に受け取り始めてから書き出しを始める。
   * Dump のときは PC の mysqldump で書き出す。
   */
  const run = async () => {
    if (!objects) return;
    const meta = FORMATS.find((item) => item.id === format)!;
    const names = objects
      .filter((object) => selected.has(object.name))
      .map((object) => object.name);
    const fileName = exportFileName(
      connectionName,
      names.length === 1 ? names[0]! : null,
      new Date(),
    );
    let path: string | null;
    try {
      path = await save({
        defaultPath: `${fileName}.${meta.extension}`,
        filters: [{ name: meta.filterName, extensions: [meta.extension] }],
      });
    } catch (error) {
      toast.error(`保存先を選べません: ${errorMessage(error)}`);
      return;
    }
    if (!path) return;
    const exportId = newId();
    setRunning({ exportId, done: 0, total: names.length, name: "" });
    let unlisten: UnlistenFn | null = null;
    try {
      unlisten = await onExportProgress((event) => {
        if (event.exportId !== exportId) return;
        setRunning(
          (current) =>
            current && { ...current, done: event.done, total: event.total, name: event.name },
        );
      });
      if (format === "dump") {
        const summary = await api.exportMysqldump(sessionId, database, {
          path,
          objects: names,
          includeDdl,
          dropIfExists: includeDdl && dropIfExists,
          includeTriggers,
          includeRoutines,
          extraArgs,
          exportId,
        });
        toast.success(
          `${summary.objects.toLocaleString()} 個のテーブル・ビューを書き出しました: ${summary.path}`,
        );
      } else {
        const summary = await api.exportDatabase(sessionId, database, {
          format,
          path,
          objects: names,
          includeDdl: isSql && includeDdl,
          dropIfExists: isSql && includeDdl && dropIfExists,
          excludeGenerated,
          exportId,
        });
        toast.success(
          `${summary.objects.toLocaleString()} 個のテーブル・ビュー（${summary.rows.toLocaleString()} 行）を書き出しました: ${summary.path}`,
        );
      }
      onClose();
    } catch (error) {
      if (isCancelled(error)) toast.info("書き出しを中止しました");
      else toast.error(`書き出しに失敗しました: ${errorMessage(error)}`);
    } finally {
      unlisten?.();
      setRunning(null);
      setCancelling(false);
    }
  };

  /**
   * 実行中の書き出しを中止する。
   */
  const cancel = () => {
    if (!running) return;
    setCancelling(true);
    api.exportCancel(running.exportId).catch((error) => {
      setCancelling(false);
      toast.error(`中止できませんでした: ${errorMessage(error)}`);
    });
  };

  const progress = running && running.total > 0 ? (running.done / running.total) * PERCENT : 0;

  return (
    <Dialog
      open
      dismissible={running === null}
      onOpenChange={(open) => !open && onClose()}
      title="データベースのエクスポート"
      description={`${database} のテーブル・ビューを 1 つのファイルに書き出します`}
      className="w-[560px]"
      footer={
        running ? (
          <Button variant="danger" disabled={cancelling} onClick={cancel}>
            {cancelling ? "中止しています…" : "中止"}
          </Button>
        ) : (
          <>
            <Button onClick={onClose}>キャンセル</Button>
            <Button
              variant="primary"
              disabled={!objects || selected.size === 0 || dumpBlocker !== null}
              onClick={() => void run()}
            >
              保存先を選んで書き出す
            </Button>
          </>
        )
      }
    >
      {running ? (
        <div className="flex flex-col gap-3 py-2">
          <div
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={running.total}
            aria-valuenow={running.done}
            className="h-2 overflow-hidden bg-row-hover"
          >
            <div
              className="h-full bg-accent transition-[width]"
              style={{ width: `${progress}%` }}
            />
          </div>
          <p className="text-sm">
            {running.done.toLocaleString()} / {running.total.toLocaleString()}
            {running.name && <span className="text-muted">：{running.name}</span>}
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          <Field label="形式">
            <div role="group" data-tabstrip className="flex gap-2">
              {formats.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={format === item.id}
                  className={cn(
                    "border px-3.5 py-1.5 text-sm",
                    format === item.id
                      ? "border-accent-text bg-accent-soft font-semibold"
                      : "border-border hover:bg-row-hover",
                  )}
                  onClick={() => changeFormat(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </Field>

          <Field
            label={`対象（${selected.size.toLocaleString()} / ${(objects?.length ?? 0).toLocaleString()}）`}
          >
            <div className="flex gap-1">
              <Button
                size="sm"
                variant="ghost"
                disabled={!objects}
                onClick={() => setSelected(new Set((objects ?? []).map((object) => object.name)))}
              >
                すべて選択
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
                選択を外す
              </Button>
            </div>
            <div className="max-h-56 overflow-auto border border-border bg-panel p-1.5">
              {loadError !== null && <p className="p-2 text-xs text-danger">{loadError}</p>}
              {objects === null && loadError === null && (
                <p className="p-2 text-xs text-muted">読み込み中…</p>
              )}
              {objects?.length === 0 && (
                <p className="p-2 text-xs text-muted">テーブルがありません</p>
              )}
              {objects?.map((object) => (
                <div key={object.name} className="px-1.5 py-0.5 hover:bg-row-hover">
                  <Checkbox
                    checked={selected.has(object.name)}
                    onChange={(checked) => toggle(object.name, checked)}
                    label={
                      <span className="flex min-w-0 items-center gap-1.5">
                        {object.kind === "view" ? (
                          <Eye size={13} className="shrink-0 text-muted" />
                        ) : (
                          <Table2 size={13} className="shrink-0 text-muted" />
                        )}
                        <span className="truncate">{object.name}</span>
                        {object.kind === "view" && (
                          <span className="shrink-0 text-xs text-muted">ビュー</span>
                        )}
                      </span>
                    }
                  />
                </div>
              ))}
            </div>
          </Field>

          <div className="flex flex-col gap-2">
            {writesSql && (
              <>
                <Checkbox
                  checked={includeDdl}
                  onChange={setIncludeDdl}
                  label="構造（CREATE 文）を含める"
                />
                <Checkbox
                  checked={includeDdl && dropIfExists}
                  disabled={!includeDdl}
                  onChange={setDropIfExists}
                  label="DROP TABLE / VIEW IF EXISTS を付ける"
                />
              </>
            )}
            {isDump && (
              <>
                <Checkbox
                  checked={includeTriggers}
                  onChange={setIncludeTriggers}
                  label="トリガーを含める"
                />
                <Checkbox
                  checked={includeRoutines}
                  onChange={setIncludeRoutines}
                  label="ルーチン（ストアドプロシージャ・関数）とイベントを含める"
                />
                <Field
                  label="追加の引数"
                  hint="mysqldump に渡す引数を --名前=値 の形で、空白で区切って書きます（例: --skip-extended-insert）。接続先・認証・SSL・出力先にかかわる引数は使えません。"
                >
                  <Input value={extraArgs} onChange={(event) => setExtraArgs(event.target.value)} />
                </Field>
              </>
            )}
            {!isDump && (
              <Checkbox
                checked={excludeGenerated}
                onChange={setExcludeChoice}
                label="生成列を除外する"
              />
            )}
            {isSql && !excludeGenerated && (
              <p className="text-xs text-warning">
                生成列には値を INSERT できないため、この SQL を流し込むとエラーになります。
              </p>
            )}
            {writesSql && selectedViews > 0 && (
              <p className="text-xs text-muted">
                {includeDdl
                  ? "ビューはデータではなく定義（CREATE VIEW）を書き出します。"
                  : "構造を含めない場合、ビューは書き出しません。"}
              </p>
            )}
            {writesSql && includeDdl && dropIfExists && (
              <p className="text-xs text-muted">
                流し込む先に同じ名前のテーブル・ビューがあると、削除してから作り直します。
              </p>
            )}
            {format === "csv" && (
              <p className="text-xs text-muted">
                テーブル・ビューごとの CSV（UTF-8・BOM 付き）を 1 つの ZIP にまとめます。NULL
                は空欄になります。
              </p>
            )}
            {format === "json" && (
              <p className="text-xs text-muted">
                テーブル名・ビュー名ごとに行を並べた 1 つの JSON にまとめます。
              </p>
            )}
            {isDump && (
              <p className="text-xs text-muted">
                PC の mysqldump（設定で指定したもの）で 1 つの SQL
                ファイルに書き出します。一貫性のため --single-transaction などを自動で付けます。
              </p>
            )}
            {dumpBlocker && <p className="text-xs text-danger">{dumpBlocker}</p>}
          </div>
        </div>
      )}
    </Dialog>
  );
}
