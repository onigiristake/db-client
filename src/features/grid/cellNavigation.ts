import type { CellPos } from "./ResultGrid";

/**
 * Tab（Shift+Tab）で移る先のセルを返す。右（左）へ 1 つ移り、行の端からは次（前）の行の先頭（末尾）へ回り込む。
 *
 * @param from 今のセル
 * @param rowCount 行の数
 * @param columnCount 列の数
 * @param backward Shift+Tab で左へ移るか
 * @returns 移る先のセル。表の最後（最初）のセルで先がなければ null
 */
export function tabTarget(
  from: CellPos,
  rowCount: number,
  columnCount: number,
  backward: boolean,
): CellPos | null {
  const index = from.row * columnCount + from.col + (backward ? -1 : 1);
  if (index < 0 || index >= rowCount * columnCount) return null;
  return { row: Math.floor(index / columnCount), col: index % columnCount };
}
