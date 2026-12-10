import { formatDialect, mariadb, mysql, sqlite } from "sql-formatter";
import type { Dialect, Driver, SqlFormatSettings, SqlIndent } from "../../lib/ipc";
import { splitStatements, statementAt } from "./splitStatements";

const FORMAT_DIALECTS = { mysql, mariadb, sqlite } as const;
const DEFAULT_TAB_WIDTH = 2;
const WIDE_TAB_WIDTH = 4;
const NO_INDENT_WIDTH = 0;
const TAB_WIDTHS: Record<SqlIndent, number> = {
  spaces2: DEFAULT_TAB_WIDTH,
  spaces4: WIDE_TAB_WIDTH,
  tab: DEFAULT_TAB_WIDTH,
  none: NO_INDENT_WIDTH,
};

export interface FormatRange {
  from: number;
  to: number;
  text: string;
}

/**
 * 整形する範囲を返す。範囲を選んでいればそこ（前後の空白は除く）、選んでいなければカーソルのある 1 文にする。
 *
 * @param doc エディタの内容
 * @param selection 選択範囲（`from`・`to`）とカーソルの位置（`head`）
 * @param dialect SQL の方言（文の区切りに使う）
 * @returns 整形する範囲と、その中身。整形する SQL がなければ null
 */
export function formatTarget(
  doc: string,
  selection: { from: number; to: number; head: number },
  dialect: Dialect,
): FormatRange | null {
  if (selection.from !== selection.to) {
    const raw = doc.slice(selection.from, selection.to);
    const text = raw.trim();
    if (text === "") return null;
    const from = selection.from + (raw.length - raw.trimStart().length);
    return { from, to: from + text.length, text };
  }
  const statement = statementAt(splitStatements(doc, dialect), selection.head);
  return statement ? { from: statement.from, to: statement.to, text: statement.text } : null;
}

/**
 * SQL を、接続の種類に合わせた方言と設定の書き方で整形する。予約語の書き方はデータ型にも当てる。
 *
 * @param text 整形する SQL
 * @param driver 接続の種類
 * @param options 整形の書き方（予約語の大文字・小文字と字下げ）
 * @returns 整形した SQL
 * @throws 構文を読めない SQL のとき
 */
export function formatSqlText(text: string, driver: Driver, options: SqlFormatSettings): string {
  return formatDialect(text, {
    dialect: FORMAT_DIALECTS[driver],
    keywordCase: options.keywordCase,
    dataTypeCase: options.keywordCase,
    tabWidth: TAB_WIDTHS[options.indent],
    useTabs: options.indent === "tab",
  });
}
