import type { ColumnMeta } from "../../lib/ipc";

export const MIN_COLUMN_WIDTH = 60;
export const MAX_COLUMN_WIDTH = 360;
const NAME_CHAR_WIDTH = 7.8;
const NAME_WIDE_CHAR_WIDTH = 12;
const TYPE_CHAR_WIDTH = 7.2;
const TYPE_WIDE_CHAR_WIDTH = 10;
const HEADER_PADDING = 17;
const HEADER_GAP = 4;
const SORT_ICON_WIDTH = 12;
const NARROW_CHAR = /[\u0020-\u007e\uff61-\uff9f]/;

/**
 * 文字列の表示幅を、半角と全角の文字数から見積もる。
 *
 * @param text 文字列
 * @param narrow 半角 1 文字の幅（px）
 * @param wide 全角 1 文字の幅（px）
 * @returns 見積もった幅（px）
 */
function textWidth(text: string, narrow: number, wide: number): number {
  let width = 0;
  for (const char of text) width += NARROW_CHAR.test(char) ? narrow : wide;
  return width;
}

/**
 * 見出し（列名・型名・並べ替えの矢印）が収まる列幅を、下限と上限の間で返す。値の長さは見ない。
 *
 * @param column 列
 * @returns 列幅（px）
 */
export function headerWidth(column: ColumnMeta): number {
  const width =
    textWidth(column.name, NAME_CHAR_WIDTH, NAME_WIDE_CHAR_WIDTH) +
    HEADER_GAP +
    textWidth(column.typeName, TYPE_CHAR_WIDTH, TYPE_WIDE_CHAR_WIDTH) +
    HEADER_GAP +
    SORT_ICON_WIDTH +
    HEADER_PADDING;
  return Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, Math.ceil(width)));
}
