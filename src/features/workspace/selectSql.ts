import type { Dialect } from "../../lib/ipc";
import { SELECT_PREVIEW_LIMIT } from "../../lib/defaults";

/**
 * 識別子を接続先の方言で引用符に囲む。
 *
 * @param name 識別子
 * @param dialect 方言
 * @returns 引用済みの識別子
 */
export function quoteIdent(name: string, dialect: Dialect): string {
  return dialect === "mysql" ? `\`${name.replace(/`/g, "``")}\`` : `"${name.replace(/"/g, '""')}"`;
}

/**
 * テーブルの中身を確かめる SELECT 文を作る。テーブルごとに 1 文（先頭から決まった件数まで）を作り、空行で区切って並べる。
 *
 * @param database DB 名
 * @param tables テーブル名（この順に並べる）
 * @param dialect 方言
 * @returns SELECT 文
 */
export function selectSql(database: string, tables: readonly string[], dialect: Dialect): string {
  const db = quoteIdent(database, dialect);
  return tables
    .map(
      (table) =>
        `SELECT *\nFROM ${db}.${quoteIdent(table, dialect)}\nLIMIT ${SELECT_PREVIEW_LIMIT};`,
    )
    .join("\n\n");
}
