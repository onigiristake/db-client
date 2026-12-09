import { useEffect, useMemo, useState } from "react";
import { Download, Plus, Trash2, Undo2 } from "lucide-react";
import type { CellValue, ColumnMeta, Dialect, ExecuteResponse } from "../../lib/ipc";
import { cn } from "../../lib/cn";
import { Button } from "../../components/ui/button";
import { toast } from "../../components/ui/toast";
import { useRowKeys } from "../../stores/rowKeys";
import { ResultGrid } from "../grid/ResultGrid";
import type { ExportTarget } from "../export/ExportDialog";
import { ChangeReviewDialog } from "../table/ChangeReviewDialog";
import { RowKeyDialog } from "../table/RowKeyDialog";
import { useRowEditing } from "../table/useRowEditing";
import { isRerunnable } from "./resultTarget";
import { useResultEditTarget, type RowKeyTarget } from "./useResultEditTarget";

export interface ExecutionRecord {
  runId: number;
  statements: string[];
  response: ExecuteResponse;
}

interface RowsView {
  key: string;
  label: string;
  sql: string;
  resultIndex: number;
  output: Extract<ExecuteResponse["results"][number]["outputs"][number], { kind: "rows" }>;
  elapsedMs: number;
}

const NO_COLUMNS: ColumnMeta[] = [];
const NO_ROWS: CellValue[][] = [];

/**
 * 実行結果から、結果セットのタブとメッセージの一覧を作る。
 *
 * @param record 実行した SQL と結果
 * @returns 結果セットとメッセージ
 */
function summarize(record: ExecutionRecord) {
  const views: RowsView[] = [];
  const messages: { key: string; text: string; error: boolean }[] = [];
  for (const result of record.response.results) {
    const sql = record.statements[result.index] ?? "";
    const head = `#${result.index + 1}`;
    if (result.error) {
      messages.push({
        key: `${head}-error`,
        text: `${head} エラー: ${result.error.message}`,
        error: true,
      });
      continue;
    }
    result.outputs.forEach((output, outputIndex) => {
      const key = `${head}-${outputIndex}`;
      if (output.kind === "rows") {
        views.push({
          key,
          label: `結果 ${views.length + 1}`,
          sql,
          resultIndex: result.index,
          output,
          elapsedMs: result.elapsedMs,
        });
        messages.push({
          key,
          text: `${head} ${output.rows.length.toLocaleString()} 行を取得${output.truncated ? "（上限で打ち切り）" : ""}（${result.elapsedMs} ms）`,
          error: false,
        });
      } else {
        const extra = [
          output.lastInsertId !== null ? `最終 INSERT ID: ${output.lastInsertId}` : "",
          output.info,
        ]
          .filter(Boolean)
          .join(" / ");
        messages.push({
          key,
          text: `${head} ${output.affectedRows.toLocaleString()} 行に作用（${result.elapsedMs} ms）${extra ? ` ${extra}` : ""}`,
          error: false,
        });
      }
    });
  }
  return { views, messages };
}

/**
 * クエリの実行結果を表示する。結果セットはタブで切り替え、メッセージは別タブにまとめる。
 * ひとつのテーブルの列だけを読んだ結果で、主キー（なければ選んで保存した、行を特定する列）がそろっていれば、
 * テーブルのタブと同じく、セル編集・行の追加・削除・複製をためてまとめて適用できる。適用した後は、
 * その結果を出した文が SELECT・WITH なら再実行して結果を差し替える。編集できない結果には理由を添えて「閲覧のみ」と出す。
 * 未適用の変更があるときに結果タブを切り替えると、破棄してよいかを確かめる。
 *
 * @param props 実行結果・実行中か・セッション ID・接続定義の ID・方言・編集が禁止されている理由（禁止されていなければ null）・
 *   エクスポートの開始処理・結果を出した文の再実行・未適用の変更があるかの通知先
 * @returns 結果パネル
 */
export function ResultsPanel({
  record,
  running,
  sessionId,
  connectionId,
  dialect,
  editDenial,
  onExport,
  onRefresh,
  onDirtyChange,
}: {
  record: ExecutionRecord | null;
  running: boolean;
  sessionId: string;
  connectionId: string;
  dialect: Dialect;
  editDenial: string | null;
  onExport: (target: ExportTarget) => void;
  onRefresh: (resultIndex: number) => Promise<void>;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const [runFor, setRunFor] = useState<number | null>(record?.runId ?? null);
  const [selectedRows, setSelectedRows] = useState<number[]>([]);
  const [rowKeyFor, setRowKeyFor] = useState<RowKeyTarget | null>(null);
  const saveRowKeys = useRowKeys((state) => state.save);
  const runId = record?.runId ?? null;
  if (runFor !== runId) {
    setRunFor(runId);
    setSelected(null);
  }

  const summary = useMemo(() => (record ? summarize(record) : null), [record]);
  const activeKey = summary
    ? selected && (selected === "messages" || summary.views.some((v) => v.key === selected))
      ? selected
      : summary.messages.some((m) => m.error) || summary.views.length === 0
        ? "messages"
        : summary.views.at(-1)!.key
    : null;
  const activeView = summary?.views.find((v) => v.key === activeKey);
  const columns = activeView?.output.columns ?? NO_COLUMNS;
  const editState = useResultEditTarget({
    sessionId,
    connectionId,
    columns,
    sql: activeView?.sql ?? "",
    dialect,
    editDenial,
  });
  const editable = editState.status === "editable";
  const editing = useRowEditing({
    sessionId,
    target: editable ? editState.target : null,
    columns: editable ? editState.columns : columns,
    rows: activeView?.output.rows ?? NO_ROWS,
    onApplied: async () => {
      if (!activeView) return;
      if (isRerunnable(activeView.sql, dialect)) await onRefresh(activeView.resultIndex);
      else toast.info("適用しました。最新の値は SQL を再実行して確認してください");
    },
  });
  const { changed, confirmDiscard } = editing;

  useEffect(() => {
    onDirtyChange(changed);
  }, [changed, onDirtyChange]);

  /**
   * 結果タブを切り替える。未適用の変更があれば、破棄してよいかを確かめる。
   *
   * @param key 切り替え先のタブ
   */
  const selectView = async (key: string) => {
    if (key === activeKey) return;
    if (!(await confirmDiscard())) return;
    setSelected(key);
  };

  /**
   * 行を特定する列を保存し（空なら解除し）、ダイアログを閉じる。
   *
   * @param next 保存する列
   */
  const saveRowKey = async (next: string[]) => {
    if (!rowKeyFor) return;
    await saveRowKeys(sessionId, rowKeyFor.database, rowKeyFor.table, next);
    setRowKeyFor(null);
    toast.success(
      next.length > 0 ? "行を特定する列を保存しました" : "行を特定する列の設定を解除しました",
    );
  };

  if (!record || !summary) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted">
        {running
          ? "実行中…"
          : "Cmd/Ctrl + Enter でカーソル位置の文を、Shift を付けると全文を実行します"}
      </div>
    );
  }

  const { views, messages } = summary;
  const hasError = messages.some((m) => m.error);

  return (
    <div className="flex h-full flex-col">
      <div
        data-ui="results-toolbar"
        className="flex shrink-0 flex-wrap items-center gap-1 px-2.5 pt-2 pb-1.5"
      >
        <div
          role="group"
          aria-label="結果の表示"
          data-tabstrip
          className="flex min-w-0 flex-wrap p-0.5"
        >
          {views.map((v) => (
            <button
              key={v.key}
              type="button"
              aria-pressed={activeKey === v.key}
              className={cn(
                "h-6 px-3 text-xs",
                activeKey === v.key ? "font-semibold" : "text-muted hover:text-fg",
              )}
              onClick={() => void selectView(v.key)}
            >
              {v.label}
            </button>
          ))}
          <button
            type="button"
            aria-pressed={activeKey === "messages"}
            data-danger={hasError ? "" : undefined}
            className={cn(
              "h-6 px-3 text-xs",
              activeKey === "messages" ? "font-semibold" : "text-muted hover:text-fg",
              hasError && "text-danger hover:text-danger",
            )}
            onClick={() => void selectView("messages")}
          >
            メッセージ{hasError ? "（エラー）" : ""}
          </button>
        </div>
        <div className="flex-1" />
        {running && <span className="text-xs text-muted">実行中…</span>}
        {activeView && editState.status === "editable" && (
          <>
            {editState.note && (
              <span className="cursor-help text-xs text-muted" title={editState.note}>
                選んだ列で行を特定
              </span>
            )}
            <Button size="sm" variant="ghost" onClick={editing.addRow}>
              <Plus size={14} />
              行を追加
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={selectedRows.length === 0}
              onClick={() => editing.deleteRows(selectedRows)}
            >
              <Trash2 size={14} />
              行を削除
            </Button>
            <Button size="sm" variant="ghost" disabled={!changed} onClick={editing.discard}>
              <Undo2 size={14} />
              変更を破棄
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={!changed}
              onClick={() => void editing.review()}
            >
              変更を確認
            </Button>
          </>
        )}
        {activeView && editState.status === "readonly" && (
          <>
            <span className="cursor-help text-xs text-muted" title={editState.reason}>
              閲覧のみ
            </span>
            {editState.rowKeyTarget && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setRowKeyFor(editState.rowKeyTarget)}
              >
                行を特定する列を選ぶ
              </Button>
            )}
          </>
        )}
        {activeView && (
          <>
            <span className="text-xs text-muted">
              {activeView.output.rows.length.toLocaleString()} 行
              {activeView.output.truncated ? "（上限で打ち切り）" : ""} · {activeView.elapsedMs} ms
            </span>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => onExport({ kind: "query", sessionId, sql: activeView.sql })}
            >
              <Download size={14} />
              エクスポート
            </Button>
          </>
        )}
      </div>
      <div className="min-h-0 flex-1">
        {activeView ? (
          <ResultGrid
            key={activeView.key}
            columns={activeView.output.columns}
            rows={editing.gridRows}
            canEdit={editable ? editing.canEdit : undefined}
            onEdit={editable ? editing.onEdit : undefined}
            onSelectedRowsChange={setSelectedRows}
            extraMenuItems={
              editable
                ? [
                    {
                      label: "行を複製",
                      disabled: selectedRows.length === 0,
                      onSelect: () => editing.duplicate(selectedRows),
                    },
                  ]
                : undefined
            }
          />
        ) : (
          <div className="selectable h-full overflow-auto p-3 font-mono text-xs">
            {messages.length === 0 && <div className="text-muted">メッセージはありません</div>}
            {messages.map((m) => (
              <div
                key={m.key}
                className={cn("py-0.5 whitespace-pre-wrap", m.error && "text-danger")}
              >
                {m.text}
              </div>
            ))}
          </div>
        )}
      </div>
      <ChangeReviewDialog
        preview={editing.preview}
        applying={editing.applying}
        onBack={editing.closePreview}
        onApply={() => void editing.apply()}
      />
      {rowKeyFor && (
        <RowKeyDialog
          table={rowKeyFor.table}
          columns={rowKeyFor.columns}
          initial={rowKeyFor.saved ?? []}
          onClose={() => setRowKeyFor(null)}
          onSave={saveRowKey}
        />
      )}
    </div>
  );
}
