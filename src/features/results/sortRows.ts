import type { CellValue, ColumnMeta } from "../../lib/ipc";
import { cellText } from "../grid/cellText";

export interface ColumnSort {
  index: number;
  descending: boolean;
}

type SortKey =
  | { rank: 0 }
  | { rank: 1; sign: number; magnitude: number; digits: string }
  | { rank: 2 | 3; text: string };

const NULL_KEY: SortKey = { rank: 0 };
const NUMBER = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;

/**
 * 数値の形の文字列を、桁を落とさずに比べられる形（符号・桁の位置・有効数字）にする。
 *
 * @param text 文字列
 * @returns 比べるためのキー。数値の形でなければ null
 */
function numberKey(text: string): SortKey | null {
  const match = NUMBER.exec(text);
  if (!match) return null;
  const integer = match[2] ?? "";
  const all = integer + (match[3] ?? "");
  if (all === "") return null;
  const first = all.search(/[1-9]/);
  if (first < 0) return { rank: 1, sign: 0, magnitude: 0, digits: "" };
  return {
    rank: 1,
    sign: match[1] === "-" ? -1 : 1,
    magnitude: integer.length - first + Number(match[4] ?? 0),
    digits: all.slice(first).replace(/0+$/, ""),
  };
}

/**
 * セルの値を比べるためのキーにする。NULL・数値・文字列・バイナリの順に小さい。
 *
 * @param value セルの値
 * @param numeric 数値の形の値を数値として比べるか
 * @returns 比べるためのキー
 */
function sortKey(value: CellValue | undefined, numeric: boolean): SortKey {
  if (value === null || value === undefined) return NULL_KEY;
  const text = cellText(value);
  if (typeof value !== "string" && value.kind === "binary") return { rank: 3, text };
  return (numeric ? numberKey(text) : null) ?? { rank: 2, text };
}

/**
 * 文字列を文字コードの順で比べる。
 *
 * @param a 比べる文字列
 * @param b 比べる文字列
 * @returns a が小さければ負、大きければ正、同じなら 0
 */
function compareText(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * 2 つのキーを比べる。
 *
 * @param a 比べるキー
 * @param b 比べるキー
 * @returns a が小さければ負、大きければ正、同じなら 0
 */
function compareKeys(a: SortKey, b: SortKey): number {
  if (a.rank === 1 && b.rank === 1) {
    if (a.sign !== b.sign) return a.sign - b.sign;
    return a.sign * (a.magnitude - b.magnitude || compareText(a.digits, b.digits));
  }
  if ("text" in a && "text" in b && a.rank === b.rank) return compareText(a.text, b.text);
  return a.rank - b.rank;
}

/**
 * 行をひとつの列の値で並べ替えた新しい配列を返す。同じ値の行は元の順を保つ。
 * 数値の列と、型名のない列（SQLite の式や集計の列）では、数値の形の値を数値として比べる。
 *
 * @param rows 行
 * @param columns 列
 * @param sort 並べ替える列と向き（null なら元の配列をそのまま返す）
 * @returns 並べ替えた行
 */
export function sortRows(
  rows: CellValue[][],
  columns: ColumnMeta[],
  sort: ColumnSort | null,
): CellValue[][] {
  const column = sort ? columns[sort.index] : undefined;
  if (!sort || !column) return rows;
  const numeric = column.numeric || column.typeName === "";
  const direction = sort.descending ? -1 : 1;
  return rows
    .map((row) => ({ row, key: sortKey(row[sort.index], numeric) }))
    .sort((a, b) => direction * compareKeys(a.key, b.key))
    .map(({ row }) => row);
}

/**
 * 列見出しを押した後の並べ替えを返す（昇順 → 降順 → なし。別の列なら昇順から）。
 *
 * @param current 今の並べ替え
 * @param index 押した列の番号
 * @returns 次の並べ替え。なしなら null
 */
export function nextSort(current: ColumnSort | null, index: number): ColumnSort | null {
  if (current?.index !== index) return { index, descending: false };
  return current.descending ? null : { index, descending: true };
}
