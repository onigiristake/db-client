import type { ExportFormat } from "../../lib/ipc";

const INVALID_FILE_NAME_CHARS = '/\\:*?"<>|';
const FIRST_PRINTABLE_CODE = 0x20;
const DELETE_CODE = 0x7f;
const TWO_DIGITS = 2;

/**
 * 生成列を除くかの既定値を返す。SQL は INSERT で流し込めるよう除き、CSV・JSON はデータとして含める。
 *
 * @param format 書き出しの形式
 * @returns 除くなら true
 */
export function defaultExcludeGenerated(format: ExportFormat): boolean {
  return format === "sql";
}

/**
 * ファイル名に付ける日時を、PC の現地時刻で `YYYYMMDDHHmmss`（14 桁）にする。
 *
 * @param date 日時
 * @returns 14 桁の日時
 */
export function exportTimestamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(TWO_DIGITS, "0");
  return [
    String(date.getFullYear()),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join("");
}

/**
 * ファイル名の一部に使えない文字（`/ \ : * ? " < > |` と制御文字）を `_` にし、前後の空白を除く。
 *
 * @param part 接続名・テーブル名など
 * @returns ファイル名に使える文字列。空になったら `_`
 */
function fileNamePart(part: string): string {
  const replaced = [...part.trim()]
    .map((char) => {
      const code = char.charCodeAt(0);
      return code < FIRST_PRINTABLE_CODE ||
        code === DELETE_CODE ||
        INVALID_FILE_NAME_CHARS.includes(char)
        ? "_"
        : char;
    })
    .join("");
  return replaced === "" ? "_" : replaced;
}

/**
 * エクスポートの既定のファイル名（拡張子なし）を作る。`接続名_対象_日時`、対象がなければ `接続名_日時` にする。
 *
 * @param connectionName 接続名
 * @param subject テーブル名・`query` など（複数テーブルのときは null）
 * @param date ファイル名に付ける日時
 * @returns ファイル名
 */
export function exportFileName(connectionName: string, subject: string | null, date: Date): string {
  const parts = [connectionName, ...(subject === null ? [] : [subject])].map(fileNamePart);
  return [...parts, exportTimestamp(date)].join("_");
}
