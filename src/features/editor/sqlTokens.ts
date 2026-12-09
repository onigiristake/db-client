import type { Dialect } from "../../lib/ipc";

export interface SqlToken {
  kind: "word" | "quoted" | "symbol";
  text: string;
}

const WORD_CHAR = /[A-Za-z0-9_$\u0080-￿]/;
const WHITESPACE = /\s/;
const EXECUTABLE_COMMENT_VERSION = /^\d*/;

/**
 * 語に使える文字かを返す。全角の空白など、空白の文字は含めない。
 *
 * @param ch 1 文字
 * @returns 語に使える文字なら true
 */
function isWordChar(ch: string): boolean {
  return WORD_CHAR.test(ch) && !WHITESPACE.test(ch);
}

/**
 * SQL を語・引用（文字列と引用した識別子）・記号に分ける。空白とコメントは捨てる。
 * 語には、引用しない識別子に使える ASCII 以外の文字（日本語のテーブル名など）も含める。
 * MySQL の実行可能コメント（`/*! … *\/`）の中身はコードとして読む。引用の中身は解釈しない。
 *
 * @param sql SQL
 * @param dialect 方言（MySQL は `#` コメント・`--` の後の空白・文字列中のバックスラッシュを扱う）
 * @returns 語・引用・記号の並び
 */
export function sqlTokens(sql: string, dialect: Dialect): SqlToken[] {
  const mysql = dialect === "mysql";
  const tokens: SqlToken[] = [];
  let inExecutableComment = false;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1] ?? "";
    if (WHITESPACE.test(ch)) {
      i += 1;
    } else if (isWordChar(ch)) {
      let end = i + 1;
      while (end < sql.length && isWordChar(sql[end]!)) end += 1;
      tokens.push({ kind: "word", text: sql.slice(i, end) });
      i = end;
    } else if (ch === "'" || ch === '"' || ch === "`") {
      let end = i + 1;
      while (end < sql.length) {
        const current = sql[end]!;
        if (mysql && ch !== "`" && current === "\\") {
          end += 2;
        } else if (current === ch) {
          if (sql[end + 1] === ch) end += 2;
          else break;
        } else {
          end += 1;
        }
      }
      tokens.push({ kind: "quoted", text: sql.slice(i, end + 1) });
      i = end + 1;
    } else if (
      (ch === "-" && next === "-" && (!mysql || /\s|^$/.test(sql[i + 2] ?? ""))) ||
      (mysql && ch === "#")
    ) {
      const end = sql.indexOf("\n", i);
      i = end < 0 ? sql.length : end + 1;
    } else if (ch === "/" && next === "*") {
      if (mysql && sql[i + 2] === "!") {
        inExecutableComment = true;
        i += 3 + (EXECUTABLE_COMMENT_VERSION.exec(sql.slice(i + 3))?.[0].length ?? 0);
      } else {
        const end = sql.indexOf("*/", i + 2);
        i = end < 0 ? sql.length : end + 2;
      }
    } else if (inExecutableComment && ch === "*" && next === "/") {
      inExecutableComment = false;
      i += 2;
    } else {
      tokens.push({ kind: "symbol", text: ch });
      i += 1;
    }
  }
  return tokens;
}
