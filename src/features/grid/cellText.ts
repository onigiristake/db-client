import type { CellValue } from "../../lib/ipc";

/**
 * コピー用にセルの値を文字列にする。NULL は空文字、バイナリは `0x` 付きの 16 進にする。
 * 長い文字列とバイナリは、受け取っている先頭部分だけになる。
 *
 * @param value セルの値
 * @returns 文字列
 */
export function cellText(value: CellValue | undefined): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (value.kind === "longText") return value.preview;
  return `0x${value.hex}`;
}

/**
 * 画面に届いている値が先頭部分だけ（切り詰め済み）かを返す。
 *
 * @param value セルの値
 * @returns 切り詰められていれば true
 */
export function isTruncated(value: CellValue | undefined): boolean {
  if (value === null || value === undefined || typeof value === "string") return false;
  if (value.kind === "longText") return true;
  return value.hex.length / 2 < value.length;
}

/**
 * 複数のセルをタブ区切り・改行区切りの文字列にする（表計算ソフトへの貼り付け用）。
 *
 * @param rows 行ごとのセルの値
 * @returns TSV 文字列
 */
export function toTsv(rows: (CellValue | undefined)[][]): string {
  return rows
    .map((cells) => cells.map((cell) => cellText(cell).replace(/[\t\n\r]/g, " ")).join("\t"))
    .join("\n");
}
