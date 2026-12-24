import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Download, Plus, RefreshCw, Trash2, Undo2 } from "lucide-react";
import { api, errorMessage, type CellValue, type TableRows } from "../../lib/ipc";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/field";
import { toast } from "../../components/ui/toast";
import { isImeComposing } from "../../lib/ime";
import { useRowKeys } from "../../stores/rowKeys";
import { ResultGrid } from "../grid/ResultGrid";
import type { ExportTarget } from "../export/ExportDialog";
import { ChangeReviewDialog } from "./ChangeReviewDialog";
import { RowKeyDialog } from "./RowKeyDialog";
import { findRowKey, resolveKeyColumns, type KeyResolution } from "./rowKeys";
import { useRowEditing } from "./useRowEditing";

const PAGE_SIZE = 200;
const NO_KEY_NOTE =
  "主キー（または NOT NULL のユニークキー）がないため、このテーブルは閲覧のみです";
const NO_ROWS: CellValue[][] = [];

interface Query {
  filter: string;
  orderBy: string | null;
  descending: boolean;
  offset: number;
}

/**
 * 行の特定のしかたについての注記を作る。主キーで編集できるなら注記は出さない。
 *
 * @param keys 行を特定する列の決まり方
 * @param isView ビューか
 * @param editDenial 編集が禁止されている理由（禁止されていなければ null）
 * @returns 注記。出さなければ null
 */
function keyNote(keys: KeyResolution, isView: boolean, editDenial: string | null): string | null {
  if (editDenial) return editDenial;
  if (isView) return NO_KEY_NOTE;
  switch (keys.kind) {
    case "primary":
      return null;
    case "chosen":
      return `主キーがないため、${keys.columns.join("・")} で行を特定します。1 行に決まらない変更は、適用時にすべて取り消します`;
    case "missing":
      return keys.source === "chosen"
        ? `行を特定する列（${keys.missing.join("・")}）がテーブルにないため、閲覧のみです。列を選び直してください`
        : NO_KEY_NOTE;
    case "none":
      return `${NO_KEY_NOTE}。行を特定する列を選ぶと編集できます`;
  }
}

/**
 * テーブルの行をページ単位で表示し、セル編集・行の追加・削除をまとめて適用する画面。
 * 再接続でセッション ID が変わっても自動では読み直さず、未適用の変更を残す（以降の操作は新しいセッションで行う）。
 * 接続のプロファイルで編集が禁止されていれば、閲覧だけにして理由を出す。
 * 主キー（または NOT NULL のユニークキー）がなければ、行を特定する列を選んで保存すると編集できる。
 *
 * @param props セッション ID・接続定義の ID・DB 名・テーブル名・エクスポートの開始処理・
 *   編集が禁止されている理由（禁止されていなければ null）
 * @returns テーブルデータ画面
 */
export const TableDataView = memo(function TableDataView({
  sessionId,
  connectionId,
  database,
  table,
  onExport,
  editDenial,
}: {
  sessionId: string;
  connectionId: string;
  database: string;
  table: string;
  onExport: (target: ExportTarget) => void;
  editDenial: string | null;
}) {
  const [query, setQuery] = useState<Query>({
    filter: "",
    orderBy: null,
    descending: false,
    offset: 0,
  });
  const [filterInput, setFilterInput] = useState("");
  const [data, setData] = useState<TableRows | null>(null);
  const [result, setResult] = useState<{ key: string; error: string | null } | null>(null);
  const [selectedRows, setSelectedRows] = useState<number[]>([]);
  const [reloadKey, setReloadKey] = useState(0);
  const [rowKeyOpen, setRowKeyOpen] = useState(false);
  const savedRowKey = useRowKeys((state) =>
    findRowKey(state.rowKeys, connectionId, database, table),
  );
  const saveRowKeys = useRowKeys((state) => state.save);
  const sessionRef = useRef(sessionId);
  const requestKey = JSON.stringify([database, table, query, reloadKey]);

  useLayoutEffect(() => {
    sessionRef.current = sessionId;
  }, [sessionId]);
  const loading = result?.key !== requestKey;
  const error = loading ? null : (result?.error ?? null);

  useEffect(() => {
    let cancelled = false;
    api
      .tableRows(sessionRef.current, {
        database,
        table,
        filter: query.filter || null,
        orderBy: query.orderBy,
        descending: query.descending,
        limit: PAGE_SIZE,
        offset: query.offset,
      })
      .then((rows) => {
        if (cancelled) return;
        setData(rows);
        setResult({ key: requestKey, error: null });
      })
      .catch((err) => !cancelled && setResult({ key: requestKey, error: errorMessage(err) }));
    return () => {
      cancelled = true;
    };
  }, [database, table, query, reloadKey, requestKey]);

  const columns = useMemo(() => data?.columns ?? [], [data]);
  const isView = data?.kind === "view";
  const keys: KeyResolution = data
    ? resolveKeyColumns(
        data.keyColumns,
        isView ? null : savedRowKey,
        columns.map((column) => column.name),
      )
    : { kind: "none" };
  const keyColumns = keys.kind === "primary" || keys.kind === "chosen" ? keys.columns : [];
  const editable = keyColumns.length > 0 && editDenial === null;
  const canChooseRowKey = data !== null && !isView && data.keyColumns.length === 0 && !editDenial;
  const note = data ? keyNote(keys, isView, editDenial) : null;
  const baseCount = data?.rows.length ?? 0;
  const excludedColumns = useMemo(
    () => new Set([...(data?.autoIncrementColumns ?? []), ...(data?.generatedColumns ?? [])]),
    [data],
  );
  const editing = useRowEditing({
    sessionId,
    target: editable ? { database, table, keyColumns, excludedColumns } : null,
    columns,
    rows: data?.rows ?? NO_ROWS,
    onApplied: () => setReloadKey((key) => key + 1),
  });
  const { confirmDiscard } = editing;

  /**
   * 検索条件やページを変える。未確定の変更があれば確認する。
   *
   * @param next 新しい条件
   */
  const changeQuery = async (next: Partial<Query>) => {
    if (!(await confirmDiscard())) return;
    setQuery((current) => ({ ...current, ...next }));
  };

  /**
   * 列見出しを押したときの並べ替え（昇順 → 降順 → なし）。
   *
   * @param index 列番号
   */
  const onSort = (index: number) => {
    const column = columns[index]?.name;
    if (column === undefined) return;
    if (query.orderBy !== column)
      void changeQuery({ orderBy: column, descending: false, offset: 0 });
    else if (!query.descending) void changeQuery({ descending: true, offset: 0 });
    else void changeQuery({ orderBy: null, descending: false, offset: 0 });
  };

  /**
   * 行を特定する列を保存し（空なら解除し）、ダイアログを閉じる。
   *
   * @param next 保存する列
   */
  const saveRowKey = async (next: string[]) => {
    await saveRowKeys(sessionId, database, table, next);
    setRowKeyOpen(false);
    toast.success(
      next.length > 0 ? "行を特定する列を保存しました" : "行を特定する列の設定を解除しました",
    );
  };

  const page = Math.floor(query.offset / PAGE_SIZE) + 1;

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border px-3 py-2">
        <form
          className="flex min-w-[260px] flex-1 items-center gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            void changeQuery({ filter: filterInput.trim(), offset: 0 });
          }}
        >
          <span className="text-xs text-muted">WHERE</span>
          <Input
            data-ui="search"
            className="h-7 font-mono text-xs"
            value={filterInput}
            placeholder="例: price > 100 AND name LIKE 'a%'"
            onChange={(event) => setFilterInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && isImeComposing(event)) event.preventDefault();
            }}
          />
          <Button size="sm" type="submit">
            絞り込む
          </Button>
        </form>
        <Button
          size="icon"
          variant="ghost"
          title="再読み込み"
          onClick={() => void confirmDiscard().then((ok) => ok && setReloadKey((k) => k + 1))}
        >
          <RefreshCw size={14} />
        </Button>
        <div className="mx-1 h-5 w-px bg-border" />
        <Button
          size="icon"
          variant="ghost"
          title="前のページ"
          disabled={query.offset === 0 || loading}
          onClick={() => void changeQuery({ offset: Math.max(0, query.offset - PAGE_SIZE) })}
        >
          <ChevronLeft size={14} />
        </Button>
        <span className="text-xs text-muted">
          {page} ページ（{query.offset + 1}〜{query.offset + baseCount} 行）
        </span>
        <Button
          size="icon"
          variant="ghost"
          title="次のページ"
          disabled={!data?.hasMore || loading}
          onClick={() => void changeQuery({ offset: query.offset + PAGE_SIZE })}
        >
          <ChevronRight size={14} />
        </Button>
        <div className="mx-1 h-5 w-px bg-border" />
        <Button size="sm" variant="ghost" disabled={!editable} onClick={editing.addRow}>
          <Plus size={14} />
          行を追加
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={!editable || selectedRows.length === 0}
          onClick={() => editing.deleteRows(selectedRows)}
        >
          <Trash2 size={14} />
          行を削除
        </Button>
        <Button size="sm" variant="ghost" disabled={!editing.changed} onClick={editing.discard}>
          <Undo2 size={14} />
          変更を破棄
        </Button>
        <Button
          size="sm"
          variant="primary"
          disabled={!editing.changed}
          onClick={() => void editing.review()}
        >
          変更を確認
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() =>
            onExport({ kind: "table", sessionId, database, table, isView: data?.kind === "view" })
          }
        >
          <Download size={14} />
          エクスポート
        </Button>
      </div>
      {note && (
        <div
          role="note"
          className="flex shrink-0 items-center gap-2 border-b border-border bg-accent-soft px-3 py-1 text-xs"
        >
          <span className="min-w-0 flex-1">{note}</span>
          {canChooseRowKey && (
            <Button size="sm" variant="ghost" onClick={() => setRowKeyOpen(true)}>
              {keys.kind === "none" ? "行を特定する列を選ぶ" : "列を変更"}
            </Button>
          )}
        </div>
      )}
      {error && (
        <div className="selectable shrink-0 bg-deleted px-3 py-2 text-xs whitespace-pre-wrap text-danger">
          {error}
        </div>
      )}
      <div className="min-h-0 flex-1">
        {data ? (
          <ResultGrid
            columns={columns}
            rows={editing.gridRows}
            canEdit={editing.canEdit}
            onEdit={editing.onEdit}
            sort={
              query.orderBy
                ? {
                    index: columns.findIndex((column) => column.name === query.orderBy),
                    descending: query.descending,
                  }
                : null
            }
            onSort={onSort}
            onSelectedRowsChange={setSelectedRows}
            extraMenuItems={[
              {
                label: "行を複製",
                disabled: !editable || selectedRows.length === 0,
                onSelect: () => editing.duplicate(selectedRows),
              },
            ]}
          />
        ) : (
          <div className="p-4 text-sm text-muted">{loading ? "読み込み中…" : ""}</div>
        )}
      </div>
      <ChangeReviewDialog
        preview={editing.preview}
        applying={editing.applying}
        onBack={editing.closePreview}
        onApply={() => void editing.apply()}
      />
      {rowKeyOpen && (
        <RowKeyDialog
          table={table}
          columns={columns.map((column) => column.name)}
          initial={savedRowKey ?? []}
          onClose={() => setRowKeyOpen(false)}
          onSave={saveRowKey}
        />
      )}
    </div>
  );
});
