import type { CellValue, ChangeSet, ColumnMeta, FieldValue, RowChange } from "../../lib/ipc";
import type { GridRow } from "../grid/ResultGrid";

export type EditValue = string | null;

export interface EditState {
  updates: Record<number, Record<string, EditValue>>;
  deleted: number[];
  inserts: Record<string, EditValue>[];
}

export const EMPTY_EDITS: EditState = { updates: {}, deleted: [], inserts: [] };

const NO_EDITED_CELLS: ReadonlySet<number> = new Set();

/**
 * 画面の値を、編集できる値（文字列か NULL）として取り出す。長い文字列やバイナリは編集できない。
 *
 * @param cell セルの値
 * @returns 編集できる値。編集できなければ undefined
 */
export function editableValue(cell: CellValue | undefined): EditValue | undefined {
  if (cell === null) return null;
  if (typeof cell === "string") return cell;
  return undefined;
}

/**
 * 既存の行のセルを書き換える。元の値に戻した場合は変更から外す。
 *
 * @param state 現在の編集状態
 * @param rowIndex 行番号
 * @param column 列名
 * @param value 新しい値
 * @param original 元の値
 * @returns 新しい編集状態
 */
export function setCell(
  state: EditState,
  rowIndex: number,
  column: string,
  value: EditValue,
  original: EditValue,
): EditState {
  const row = { ...(state.updates[rowIndex] ?? {}) };
  if (value === original) {
    delete row[column];
  } else {
    row[column] = value;
  }
  const updates = { ...state.updates };
  if (Object.keys(row).length === 0) {
    delete updates[rowIndex];
  } else {
    updates[rowIndex] = row;
  }
  return { ...state, updates };
}

/**
 * 追加する行のセルを書き換える。
 *
 * @param state 現在の編集状態
 * @param insertIndex 追加行の番号
 * @param column 列名
 * @param value 新しい値
 * @returns 新しい編集状態
 */
export function setInsertCell(
  state: EditState,
  insertIndex: number,
  column: string,
  value: EditValue,
): EditState {
  const inserts = state.inserts.map((row, index) =>
    index === insertIndex ? { ...row, [column]: value } : row,
  );
  return { ...state, inserts };
}

/**
 * 既存の行を削除予定にする。すでに削除予定なら取り消す。
 *
 * @param state 現在の編集状態
 * @param rowIndexes 行番号
 * @returns 新しい編集状態
 */
export function toggleDeleted(state: EditState, rowIndexes: number[]): EditState {
  const deleted = new Set(state.deleted);
  const allDeleted = rowIndexes.every((index) => deleted.has(index));
  for (const index of rowIndexes) {
    if (allDeleted) deleted.delete(index);
    else deleted.add(index);
  }
  return { ...state, deleted: [...deleted].sort((a, b) => a - b) };
}

/**
 * 空の追加行を足す。値を入れなかった列は DB の既定値になる。
 *
 * @param state 現在の編集状態
 * @returns 新しい編集状態
 */
export function addInsert(state: EditState): EditState {
  return { ...state, inserts: [...state.inserts, {}] };
}

export type DuplicateResult =
  { ok: true; state: EditState; added: number } | { ok: false; row: number; column: string };

/**
 * 行を複製した追加行を、選んだ順に末尾へ足す。値を入れない列（自動採番・生成列）は DB に任せる。
 * 既存の行は未適用の書き換えを反映した値を、追加行は入れてある値を写す。
 * 値を入れる列に編集できない値（長い文字列・バイナリ）が 1 つでもあれば、何も足さない。
 *
 * @param state 現在の編集状態
 * @param rowIndexes 複製する行の番号（追加行は既存行の後ろに続く番号）
 * @param context 列・元の行・値を入れない列
 * @returns 足した後の編集状態と足した行数。複製できなければ、その行番号と列名
 */
export function duplicateRows(
  state: EditState,
  rowIndexes: readonly number[],
  context: { columns: ColumnMeta[]; rows: CellValue[][]; excludedColumns: ReadonlySet<string> },
): DuplicateResult {
  const copies: Record<string, EditValue>[] = [];
  for (const rowIndex of rowIndexes) {
    if (rowIndex >= context.rows.length) {
      const insert = state.inserts[rowIndex - context.rows.length];
      if (!insert) continue;
      copies.push(
        Object.fromEntries(
          Object.entries(insert).filter(([column]) => !context.excludedColumns.has(column)),
        ),
      );
      continue;
    }
    const changes = state.updates[rowIndex] ?? {};
    const copy: Record<string, EditValue> = {};
    for (const [colIndex, column] of context.columns.entries()) {
      if (context.excludedColumns.has(column.name)) continue;
      const value = Object.hasOwn(changes, column.name)
        ? (changes[column.name] ?? null)
        : editableValue(context.rows[rowIndex]?.[colIndex]);
      if (value === undefined) return { ok: false, row: rowIndex, column: column.name };
      copy[column.name] = value;
    }
    copies.push(copy);
  }
  return {
    ok: true,
    state: { ...state, inserts: [...state.inserts, ...copies] },
    added: copies.length,
  };
}

/**
 * 追加行を取り除く。
 *
 * @param state 現在の編集状態
 * @param insertIndexes 追加行の番号
 * @returns 新しい編集状態
 */
export function removeInserts(state: EditState, insertIndexes: number[]): EditState {
  const removing = new Set(insertIndexes);
  return { ...state, inserts: state.inserts.filter((_, index) => !removing.has(index)) };
}

/**
 * 元の行に未適用の変更を重ねて、グリッドに出す行を作る。書き換えたセルに印を付け、削除予定の行と追加行を区別する。
 * 追加行は既存の行の後ろに並べる。書き換えていない行は元のセルの並びをそのまま使う（大きな結果でも軽く作り直せるように）。
 *
 * @param rows 元の行
 * @param columns 列（列名は DB の列名）
 * @param state 編集状態
 * @returns グリッドの行
 */
export function toEditedGridRows(
  rows: CellValue[][],
  columns: ColumnMeta[],
  state: EditState,
): GridRow[] {
  const deleted = new Set(state.deleted);
  const existing = rows.map((cells, rowIndex) => {
    const status = deleted.has(rowIndex) ? ("deleted" as const) : undefined;
    const changes = state.updates[rowIndex];
    if (!changes) return { cells, edited: NO_EDITED_CELLS, status };
    const edited = new Set<number>();
    const merged = cells.map((cell, colIndex) => {
      const name = columns[colIndex]?.name ?? "";
      if (Object.hasOwn(changes, name)) {
        edited.add(colIndex);
        return changes[name] ?? null;
      }
      return cell;
    });
    return { cells: merged, edited, status };
  });
  const inserted = state.inserts.map((values) => ({
    cells: columns.map((column) =>
      Object.hasOwn(values, column.name) ? (values[column.name] ?? null) : null,
    ),
    edited: new Set(
      columns.flatMap((column, colIndex) => (Object.hasOwn(values, column.name) ? [colIndex] : [])),
    ),
    status: "added" as const,
  }));
  return [...existing, ...inserted];
}

/**
 * 未確定の変更があるかを返す。
 *
 * @param state 編集状態
 * @returns 変更があれば true
 */
export function hasChanges(state: EditState): boolean {
  return (
    Object.keys(state.updates).length > 0 || state.deleted.length > 0 || state.inserts.length > 0
  );
}

/**
 * 編集状態から、Rust に渡す変更の一覧を作る。削除・更新・追加の順に並べる。
 *
 * @param state 編集状態
 * @param context 対象のテーブル・キー列・列・元の行
 * @returns 変更の一覧
 * @throws キー列が見つからない、またはキーの値が編集できない形のとき
 */
export function buildChangeSet(
  state: EditState,
  context: {
    database: string;
    table: string;
    keyColumns: string[];
    columns: ColumnMeta[];
    rows: CellValue[][];
  },
): ChangeSet {
  const keyIndexes = context.keyColumns.map((name) => {
    const index = context.columns.findIndex((column) => column.name === name);
    if (index < 0) throw new Error(`キー列 ${name} が結果にありません`);
    return index;
  });
  /**
   * 行のキーの値を取り出す。
   *
   * @param rowIndex 行番号
   * @returns キーの値
   */
  const keyOf = (rowIndex: number): EditValue[] =>
    keyIndexes.map((columnIndex) => {
      const value = editableValue(context.rows[rowIndex]?.[columnIndex]);
      if (value === undefined) {
        throw new Error(`${rowIndex + 1} 行目のキーの値が長すぎるかバイナリのため、編集できません`);
      }
      return value;
    });
  /**
   * 列名と値の組を変更用の形にする。
   *
   * @param values 列名と値
   * @returns 値の並び
   */
  const fields = (values: Record<string, EditValue>): FieldValue[] =>
    Object.entries(values).map(([column, value]) => ({ column, value }));

  const deleted = new Set(state.deleted);
  const changes: RowChange[] = [];
  for (const rowIndex of state.deleted) {
    changes.push({ kind: "delete", key: keyOf(rowIndex) });
  }
  for (const [rowIndexText, values] of Object.entries(state.updates)) {
    const rowIndex = Number(rowIndexText);
    if (deleted.has(rowIndex)) continue;
    changes.push({ kind: "update", key: keyOf(rowIndex), values: fields(values) });
  }
  for (const values of state.inserts) {
    changes.push({ kind: "insert", values: fields(values) });
  }
  return {
    database: context.database,
    table: context.table,
    keyColumns: context.keyColumns,
    changes,
  };
}
