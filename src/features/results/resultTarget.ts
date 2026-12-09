import type { ColumnMeta, Dialect } from "../../lib/ipc";
import { sqlTokens, type SqlToken } from "../editor/sqlTokens";

export type ResultSource =
  | { ok: true; database: string; table: string; columnNames: string[] }
  | { ok: false; reason: string };

const MULTI_SOURCE_WORDS = new Set(["JOIN", "STRAIGHT_JOIN", "UNION", "INTERSECT", "EXCEPT"]);
const FROM_CLAUSE_ENDS = new Set([
  "WHERE",
  "GROUP",
  "HAVING",
  "WINDOW",
  "ORDER",
  "LIMIT",
  "OFFSET",
  "FOR",
  "LOCK",
  "INTO",
]);
const MAIN_STATEMENT_WORDS = new Set([
  "SELECT",
  "INSERT",
  "UPDATE",
  "DELETE",
  "REPLACE",
  "VALUES",
  "TABLE",
]);

/**
 * 識別子のトークンから名前を取り出す。引用した識別子は引用を外す。
 *
 * @param token 語か引用のトークン
 * @returns 名前
 */
function identifierName(token: SqlToken): string {
  if (token.kind !== "quoted") return token.text;
  const quote = token.text[0]!;
  return token.text.slice(1, -1).replaceAll(quote + quote, quote);
}

/**
 * FROM の直後にあるテーブル名を取り出す。`db.table` のような修飾は除く。
 *
 * @param tokens トークンの並び
 * @param index テーブル名が始まる位置
 * @returns テーブル名。名前がなければ null
 */
function tableNameAt(tokens: readonly SqlToken[], index: number): string | null {
  let name: string | null = null;
  for (let i = index; i < tokens.length; i += 2) {
    const token = tokens[i]!;
    if (token.kind === "symbol") return name;
    name = identifierName(token);
    const separator = tokens[i + 1];
    if (separator?.kind !== "symbol" || separator.text !== ".") return name;
  }
  return name;
}

/**
 * 結果の行を読んでいるテーブルの名前を、SQL から取り出す。最上位の FROM と、FROM 句のサブクエリの中の FROM が読む
 * テーブルを返す（WHERE などのサブクエリが読むテーブルは含めない）。
 * JOIN・UNION・INTERSECT・EXCEPT を含むか、FROM 句（サブクエリの FROM 句も含む）でカンマを使っていれば null。
 * 列の出どころだけでは、自己結合・UNION・ビュー越しの行を見分けられない（SQLite は別名を返さず、ビューの列を元のテーブルの列として返す）
 * ため、SQL も確かめる。
 *
 * @param sql 結果を出した 1 文の SQL
 * @param dialect 方言
 * @returns 読んでいるテーブルの名前（修飾を除き、引用を外したもの）。複数のテーブルから読んでいれば null
 */
export function sourceTables(sql: string, dialect: Dialect): string[] | null {
  const tokens = sqlTokens(sql, dialect);
  let depth = 0;
  const fromDepths: number[] = [];
  const sourceDepths = new Set([0]);
  const names: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.kind === "symbol") {
      if (token.text === "(") {
        depth += 1;
      } else if (token.text === ")") {
        sourceDepths.delete(depth);
        depth -= 1;
        while (fromDepths.length > 0 && fromDepths.at(-1)! > depth) fromDepths.pop();
      } else if (token.text === "," && fromDepths.at(-1) === depth) {
        return null;
      }
      continue;
    }
    if (token.kind !== "word") continue;
    const word = token.text.toUpperCase();
    if (MULTI_SOURCE_WORDS.has(word)) return null;
    if (word === "FROM") {
      if (fromDepths.at(-1) !== depth) fromDepths.push(depth);
      if (!sourceDepths.has(depth)) continue;
      const next = tokens[index + 1];
      if (next?.kind === "symbol" && next.text === "(") {
        sourceDepths.add(depth + 1);
      } else {
        const name = tableNameAt(tokens, index + 1);
        if (name !== null) names.push(name);
      }
    } else if (fromDepths.at(-1) === depth && FROM_CLAUSE_ENDS.has(word)) {
      fromDepths.pop();
    }
  }
  return names;
}

/**
 * クエリの結果を、どのテーブルの行として編集できるかを決める。
 * すべての列が同じテーブル（同じ別名）の列そのもので、同じ列が重ならず、SQL がそのテーブルを直接（ビューや WITH の名前を通さずに）
 * 読んでいるときに限る。テーブル名は大文字・小文字を区別せずに比べる。
 *
 * @param columns 結果の列
 * @param sql 結果を出した 1 文の SQL
 * @param dialect 方言
 * @returns 対象の DB・テーブルと、結果の列ごとの元の列名。編集できなければ理由
 */
export function resultSource(
  columns: readonly ColumnMeta[],
  sql: string,
  dialect: Dialect,
): ResultSource {
  if (columns.length === 0) return { ok: false, reason: "列がないため、閲覧のみです" };
  const origins = columns.map((column) => column.origin);
  const first = origins[0];
  if (!first || origins.some((origin) => origin === null)) {
    return { ok: false, reason: "式や集計など、テーブルの列でない列を含むため、閲覧のみです" };
  }
  const sameTable = origins.every(
    (origin) =>
      origin!.database === first.database &&
      origin!.table === first.table &&
      origin!.tableAlias === first.tableAlias,
  );
  if (!sameTable) return { ok: false, reason: "複数のテーブルの列を含むため、閲覧のみです" };
  const columnNames = origins.map((origin) => origin!.column);
  if (new Set(columnNames).size !== columnNames.length) {
    return { ok: false, reason: "同じ列を 2 回以上含むため、閲覧のみです" };
  }
  const sources = sourceTables(sql, dialect);
  if (sources === null) {
    return {
      ok: false,
      reason: "結合（JOIN やカンマ区切りの FROM）や UNION などを含むため、閲覧のみです",
    };
  }
  const table = first.table.toLowerCase();
  if (sources.length === 0 || sources.some((name) => name.toLowerCase() !== table)) {
    return {
      ok: false,
      reason: `${first.table} を直接読んでいない（ビューや WITH の名前を通している）ため、閲覧のみです`,
    };
  }
  return { ok: true, database: first.database, table: first.table, columnNames };
}

/**
 * 適用した後に、結果を出した文をそのまま再実行してよいかを返す。読み取りの文（SELECT・`(` で始まる文と、
 * 本体が SELECT の WITH）に限る。`WITH … DELETE … RETURNING` のように行を返す書き込みは再実行しない。
 *
 * @param sql 結果を出した 1 文の SQL
 * @param dialect 方言
 * @returns 再実行してよければ true
 */
export function isRerunnable(sql: string, dialect: Dialect): boolean {
  const tokens = sqlTokens(sql, dialect);
  const first = tokens[0];
  if (!first) return false;
  if (first.kind === "symbol") return first.text === "(";
  const head = first.kind === "word" ? first.text.toUpperCase() : "";
  if (head === "SELECT") return true;
  if (head !== "WITH") return false;
  let depth = 0;
  for (const token of tokens.slice(1)) {
    if (token.kind === "symbol") {
      if (token.text === "(") depth += 1;
      else if (token.text === ")") depth -= 1;
      continue;
    }
    const word = token.kind === "word" ? token.text.toUpperCase() : "";
    if (depth === 0 && MAIN_STATEMENT_WORDS.has(word)) return word === "SELECT";
  }
  return false;
}
