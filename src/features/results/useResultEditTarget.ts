import { useEffect, useMemo, useState } from "react";
import { api, errorMessage, type ColumnMeta, type Dialect, type TableDetail } from "../../lib/ipc";
import { useRowKeys } from "../../stores/rowKeys";
import { findRowKey, resolveKeyColumns } from "../table/rowKeys";
import type { EditTarget } from "../table/useRowEditing";
import { resultSource } from "./resultTarget";

export interface RowKeyTarget {
  database: string;
  table: string;
  columns: string[];
  saved: string[] | null;
}

export type ResultEditState =
  | { status: "loading" }
  | { status: "readonly"; reason: string; rowKeyTarget: RowKeyTarget | null }
  | { status: "editable"; target: EditTarget; columns: ColumnMeta[]; note: string | null };

const NO_KEY_REASON = "主キー（または NOT NULL のユニークキー）がないため、閲覧のみです";

/**
 * クエリの結果を編集できるかを決める。列の出どころと SQL から対象のテーブルを決め、テーブルの構造を読んで、
 * 主キー（なければ選んで保存した、行を特定する列）が結果にそろっているときだけ編集できるようにする。
 * 編集に使う列は、結果の列名ではなく元の列名にする。
 *
 * @param options セッション ID・接続定義の ID・結果の列・結果を出した 1 文の SQL・方言・
 *   編集が禁止されている理由（禁止されていなければ null）
 * @returns 読み込み中・閲覧のみ（理由と、行を特定する列を選べるテーブル）・編集できる（対象と編集用の列）のいずれか
 */
export function useResultEditTarget({
  sessionId,
  connectionId,
  columns,
  sql,
  dialect,
  editDenial,
}: {
  sessionId: string;
  connectionId: string;
  columns: ColumnMeta[];
  sql: string;
  dialect: Dialect;
  editDenial: string | null;
}): ResultEditState {
  const source = useMemo(() => resultSource(columns, sql, dialect), [columns, sql, dialect]);
  const database = source.ok ? source.database : "";
  const table = source.ok ? source.table : "";
  const requestKey = source.ok && !editDenial ? JSON.stringify([sessionId, database, table]) : null;
  const [loaded, setLoaded] = useState<{
    key: string;
    detail: TableDetail | null;
    error: string | null;
  } | null>(null);
  const savedRowKey = useRowKeys((state) =>
    findRowKey(state.rowKeys, connectionId, database, table),
  );

  useEffect(() => {
    if (requestKey === null) return;
    let cancelled = false;
    api
      .schemaTableDetail(sessionId, database, table)
      .then((detail) => !cancelled && setLoaded({ key: requestKey, detail, error: null }))
      .catch(
        (error) =>
          !cancelled && setLoaded({ key: requestKey, detail: null, error: errorMessage(error) }),
      );
    return () => {
      cancelled = true;
    };
  }, [requestKey, sessionId, database, table]);

  const current = loaded !== null && loaded.key === requestKey ? loaded : null;
  const detail = current?.detail ?? null;
  const editColumns = useMemo(
    () =>
      source.ok
        ? columns.map((column, index) => ({ ...column, name: source.columnNames[index]! }))
        : columns,
    [columns, source],
  );
  const excludedColumns = useMemo(
    () =>
      new Set(
        (detail?.columns ?? [])
          .filter((column) => column.autoIncrement || column.generated)
          .map((column) => column.name),
      ),
    [detail],
  );

  if (editDenial) return { status: "readonly", reason: editDenial, rowKeyTarget: null };
  if (!source.ok) return { status: "readonly", reason: source.reason, rowKeyTarget: null };
  if (!current) return { status: "loading" };
  if (!detail) {
    return {
      status: "readonly",
      reason: `テーブルの情報を取得できないため、閲覧のみです: ${current.error ?? ""}`,
      rowKeyTarget: null,
    };
  }
  if (detail.kind === "view") {
    return { status: "readonly", reason: "ビューの結果は閲覧のみです", rowKeyTarget: null };
  }
  const rowKeyTarget: RowKeyTarget | null =
    detail.keyColumns.length === 0
      ? {
          database,
          table,
          columns: detail.columns.map((column) => column.name),
          saved: savedRowKey,
        }
      : null;
  const keys = resolveKeyColumns(detail.keyColumns, savedRowKey, source.columnNames);
  switch (keys.kind) {
    case "none":
      return {
        status: "readonly",
        reason: `${NO_KEY_REASON}。行を特定する列を選ぶと編集できます`,
        rowKeyTarget,
      };
    case "missing":
      return {
        status: "readonly",
        reason:
          keys.source === "primary"
            ? `主キーの列（${keys.missing.join("・")}）が結果にないため、閲覧のみです`
            : `行を特定する列（${keys.missing.join("・")}）が結果にないため、閲覧のみです`,
        rowKeyTarget,
      };
    case "primary":
    case "chosen":
      return {
        status: "editable",
        target: { database, table, keyColumns: keys.columns, excludedColumns },
        columns: editColumns,
        note:
          keys.kind === "chosen"
            ? `主キーがないため、${keys.columns.join("・")} で行を特定します。1 行に決まらない変更は、適用時にすべて取り消します`
            : null,
      };
  }
}
