import type { RowKey } from "../../lib/ipc";

export type KeyResolution =
  | { kind: "primary"; columns: string[] }
  | { kind: "chosen"; columns: string[] }
  | { kind: "none" }
  | { kind: "missing"; source: "primary" | "chosen"; columns: string[]; missing: string[] };

/**
 * 接続・DB・テーブルに保存してある、行を特定する列を探す。
 *
 * @param rowKeys 保存してある一覧
 * @param connectionId 接続定義の ID
 * @param database DB 名
 * @param table テーブル名
 * @returns 列名の並び。保存していなければ null
 */
export function findRowKey(
  rowKeys: readonly RowKey[],
  connectionId: string,
  database: string,
  table: string,
): string[] | null {
  return (
    rowKeys.find(
      (key) =>
        key.connectionId === connectionId && key.database === database && key.table === table,
    )?.columns ?? null
  );
}

/**
 * 編集で行を特定する列を決める。主キー（または NOT NULL のユニークキー）を優先し、なければ選んで保存した列を使う。
 * 使う列が結果にそろっていなければ、足りない列を返す。
 *
 * @param primary 主キー（または NOT NULL のユニークキー）の列。なければ空
 * @param chosen 選んで保存した列。なければ null
 * @param columnNames 結果にある列名
 * @returns 使う列と、その出どころ。足りない列があれば missing
 */
export function resolveKeyColumns(
  primary: readonly string[],
  chosen: readonly string[] | null,
  columnNames: readonly string[],
): KeyResolution {
  const source = primary.length > 0 ? "primary" : chosen && chosen.length > 0 ? "chosen" : null;
  if (!source) return { kind: "none" };
  const columns = [...(source === "primary" ? primary : chosen!)];
  const present = new Set(columnNames);
  const missing = columns.filter((column) => !present.has(column));
  if (missing.length > 0) return { kind: "missing", source, columns, missing };
  return { kind: source, columns };
}
