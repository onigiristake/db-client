import { useCallback, useMemo, useState } from "react";
import { api, errorMessage, type CellValue, type ColumnMeta } from "../../lib/ipc";
import { confirmDialog } from "../../components/ui/confirm";
import { toast } from "../../components/ui/toast";
import {
  EMPTY_EDITS,
  addInsert,
  buildChangeSet,
  duplicateRows,
  editableValue,
  hasChanges,
  removeInserts,
  setCell,
  setInsertCell,
  toEditedGridRows,
  toggleDeleted,
  type EditState,
} from "./editState";

export interface EditTarget {
  database: string;
  table: string;
  keyColumns: string[];
  excludedColumns: ReadonlySet<string>;
}

/**
 * 行の編集（セルの書き換え・行の追加・削除・複製）を未適用の変更としてため、SQL を確かめてからまとめて適用する。
 * テーブルのタブとクエリの結果で使う。元の行（`rows`）が入れ替わったときと、編集できなくなったとき
 * （`target` が null になった。一時的な許可を戻した・キー列の設定が変わったなど）は、ためた変更を捨てる（もう適用できないため）。
 * `columns` の列名は DB の列名にする（クエリの結果で別名を付けた列も、元の列名にしてから渡す）。
 *
 * @param options セッション ID・対象のテーブルとキー列・値を入れない列（編集できなければ null）・列・元の行・
 *   適用した後の処理
 * @returns 編集状態・グリッドに出す行・操作
 */
export function useRowEditing({
  sessionId,
  target,
  columns,
  rows,
  onApplied,
}: {
  sessionId: string;
  target: EditTarget | null;
  columns: ColumnMeta[];
  rows: CellValue[][];
  onApplied: () => void | Promise<void>;
}) {
  const [edits, setEdits] = useState<EditState>(EMPTY_EDITS);
  const [editsFor, setEditsFor] = useState(rows);
  const [preview, setPreview] = useState<string[] | null>(null);
  const [applying, setApplying] = useState(false);
  const editable = target !== null;
  const [editableBefore, setEditableBefore] = useState(editable);
  if (editsFor !== rows || editableBefore !== editable) {
    setEditsFor(rows);
    setEditableBefore(editable);
    if (editsFor !== rows || !editable) {
      setEdits(EMPTY_EDITS);
      setPreview(null);
    }
  }

  const baseCount = rows.length;
  const changed = hasChanges(edits);
  const gridRows = useMemo(() => toEditedGridRows(rows, columns, edits), [rows, columns, edits]);

  /**
   * 変更を捨ててよいかを確かめる。変更がなければ確認しない。
   *
   * @returns 続けてよければ true
   */
  const confirmDiscard = useCallback(async () => {
    if (!changed) return true;
    return confirmDialog({
      title: "未確定の変更があります",
      message: "適用していない変更を破棄して続けますか？",
      confirmLabel: "破棄して続ける",
      danger: true,
    });
  }, [changed]);

  /**
   * セルを編集したときに編集状態へ反映する。
   *
   * @param row 行番号（追加行は既存行の後ろに続く番号）
   * @param col 列番号
   * @param value 新しい値
   */
  const onEdit = (row: number, col: number, value: string | null) => {
    const column = columns[col]?.name;
    if (!column || !target) return;
    if (row >= baseCount) {
      setEdits((current) => setInsertCell(current, row - baseCount, column, value));
      return;
    }
    const original = editableValue(rows[row]?.[col]);
    if (original === undefined) return;
    setEdits((current) => setCell(current, row, column, value, original));
  };

  /**
   * 編集できるセルかを返す。削除予定の行と、長い文字列・バイナリのセルは編集できない。
   *
   * @param row 行番号
   * @param col 列番号
   * @returns 編集できれば true
   */
  const canEdit = (row: number, col: number) => {
    if (!target) return false;
    if (row >= baseCount) return true;
    if (edits.deleted.includes(row)) return false;
    return editableValue(rows[row]?.[col]) !== undefined;
  };

  /**
   * 空の追加行を足す。
   */
  const addRow = () => {
    if (target) setEdits((current) => addInsert(current));
  };

  /**
   * 選んだ行を削除予定にする。追加行なら取り除く。
   *
   * @param selected 選んだ行番号
   */
  const deleteRows = (selected: readonly number[]) => {
    if (!target) return;
    const existing = selected.filter((row) => row < baseCount);
    const inserted = selected.filter((row) => row >= baseCount).map((row) => row - baseCount);
    setEdits((current) => {
      let next = current;
      if (existing.length > 0) next = toggleDeleted(next, existing);
      if (inserted.length > 0) next = removeInserts(next, inserted);
      return next;
    });
  };

  /**
   * 選んだ行を複製し、未適用の追加行として末尾に足す。値を入れない列（自動採番・生成列）には値を入れない。
   * 写せない値（長い文字列・バイナリ）があれば何も足さず、理由を出す。
   *
   * @param selected 選んだ行番号
   */
  const duplicate = (selected: readonly number[]) => {
    if (!target) return;
    const result = duplicateRows(edits, selected, {
      columns,
      rows,
      excludedColumns: target.excludedColumns,
    });
    if (!result.ok) {
      toast.error(
        `${result.row + 1} 行目の「${result.column}」はバイナリか長い文字列のため、複製できません`,
      );
      return;
    }
    setEdits(result.state);
    toast.success(`${result.added.toLocaleString()} 行を末尾に追加しました`);
  };

  /**
   * 未適用の変更をすべて捨てる。
   */
  const discard = () => setEdits(EMPTY_EDITS);

  /**
   * 変更を Rust に渡す形にする。
   *
   * @param editTarget 対象のテーブルとキー列
   * @returns 変更の一覧
   */
  const changeSetFor = (editTarget: EditTarget) =>
    buildChangeSet(edits, {
      database: editTarget.database,
      table: editTarget.table,
      keyColumns: editTarget.keyColumns,
      columns,
      rows,
    });

  /**
   * 変更を SQL にして確認ダイアログを開く。
   */
  const review = async () => {
    if (!target) return;
    try {
      const response = await api.tableApplyChanges(sessionId, changeSetFor(target), true);
      setPreview(response.statements);
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  /**
   * 確認した変更をトランザクションで適用し、適用した後の処理を呼ぶ。
   */
  const apply = async () => {
    if (!target) return;
    setApplying(true);
    try {
      const response = await api.tableApplyChanges(sessionId, changeSetFor(target), false);
      toast.success(`${response.affectedRows.toLocaleString()} 行に変更を適用しました`);
      setPreview(null);
      setEdits(EMPTY_EDITS);
      await onApplied();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setApplying(false);
    }
  };

  return {
    changed,
    gridRows,
    preview,
    applying,
    confirmDiscard,
    onEdit,
    canEdit,
    addRow,
    deleteRows,
    duplicate,
    discard,
    review,
    apply,
    closePreview: () => setPreview(null),
  };
}
