import type { Dialect } from "../../lib/ipc";

export interface SqlStatement {
  text: string;
  from: number;
  to: number;
}

type State = "normal" | "single" | "double" | "backtick" | "lineComment" | "blockComment";

const WORD_CHAR = /[A-Za-z0-9_$]/;
const WHITESPACE = /\s/;
const COMPOUND_OBJECTS = new Set(["TRIGGER", "PROCEDURE", "FUNCTION", "EVENT"]);
const COMPOUND_SCAN_WORDS = 8;
const END_SUFFIXES_WITHOUT_DEPTH = new Set(["IF", "LOOP", "WHILE", "REPEAT"]);
const OPERATORS_AFTER_IDENTIFIER = new Set(["=", "<", ">", "+", "-", "*", "/", "%", "!"]);
const IDENTIFIER_FOLLOWERS = new Set([...OPERATORS_AFTER_IDENTIFIER, ",", ")"]);
const QUALIFIER_CHARS = new Set([".", "@"]);
const MEMBER_ACCESS = ".";

/**
 * 指定位置より前にある、空白でない最初の文字を返す。
 *
 * @param sql SQL
 * @param index 位置
 * @returns 文字（なければ空文字）
 */
function previousSignificant(sql: string, index: number): string {
  for (let i = index - 1; i >= 0; i -= 1) {
    const ch = sql[i]!;
    if (!WHITESPACE.test(ch)) return ch;
  }
  return "";
}

/**
 * 指定位置以降にある、空白とコメントを除いた最初の文字を返す。MySQL の実行可能コメントはコードとして扱う。
 *
 * @param sql SQL
 * @param index 位置
 * @param mysql MySQL の方言か（`#` コメントと、`--` の後に空白が必要な規則を扱う）
 * @returns 文字（なければ空文字）
 */
function nextSignificant(sql: string, index: number, mysql: boolean): string {
  let i = index;
  while (i < sql.length) {
    const ch = sql[i]!;
    const following = sql[i + 1] ?? "";
    const lineComment =
      (ch === "-" && following === "-" && (!mysql || /\s|^$/.test(sql[i + 2] ?? ""))) ||
      (mysql && ch === "#");
    if (WHITESPACE.test(ch)) {
      i += 1;
    } else if (lineComment) {
      const end = sql.indexOf("\n", i);
      if (end < 0) return "";
      i = end + 1;
    } else if (ch === "/" && following === "*" && sql[i + 2] !== "!") {
      const end = sql.indexOf("*/", i + 2);
      if (end < 0) return "";
      i = end + 2;
    } else {
      return ch;
    }
  }
  return "";
}

/**
 * 先頭の空白とコメント（`--`・ブロックコメント・MySQL の `#`）を取り除く。MySQL の実行可能コメントは残す。
 *
 * @param sql SQL
 * @param dialect 方言
 * @returns コードが始まる位置からの SQL
 */
export function stripLeadingComments(sql: string, dialect: Dialect): string {
  let rest = sql.trimStart();
  for (;;) {
    if (rest.startsWith("--") || (dialect === "mysql" && rest.startsWith("#"))) {
      const end = rest.indexOf("\n");
      rest = end < 0 ? "" : rest.slice(end + 1).trimStart();
    } else if (rest.startsWith("/*") && !rest.startsWith("/*!")) {
      const end = rest.indexOf("*/");
      rest = end < 0 ? "" : rest.slice(end + 2).trimStart();
    } else {
      return rest;
    }
  }
}

/**
 * SQL を 1 文ずつに分ける。引用符・バッククォート・コメントの中の `;` では区切らない。
 * `CREATE TRIGGER` などの BEGIN〜END の中も区切らない（MySQL の `DELIMITER` 構文は扱わない）。
 * `NEW.end`・`SET begin = 1`・`SELECT start, end` のように列名・変数として使われた BEGIN・END・CASE は、ブロックとして数えない。
 * CASE 式の END は、後ろに演算子や `,` `)` が続いても CASE を閉じる。
 *
 * @param sql エディタの内容
 * @param dialect SQL の方言（MySQL は `#` コメントとバックスラッシュのエスケープを扱う）
 * @returns 文の並び（コメントだけの区間は含めない）
 */
export function splitStatements(sql: string, dialect: Dialect): SqlStatement[] {
  const mysql = dialect === "mysql";
  const statements: SqlStatement[] = [];
  let state: State = "normal";
  let start = 0;
  let hasCode = false;
  let word = "";
  let wordStart = 0;
  let words: string[] = [];
  let compound = false;
  let blocks: ("BEGIN" | "CASE")[] = [];
  let pendingEnd = false;

  /**
   * 読み終えた単語を処理し、開いている BEGIN・CASE の並びを更新する。前後の文字から識別子として使われた語は数えない。
   * END の直後が単語なら、`END IF`・`END CASE` などを見分けるため次の単語まで判断を保留する。
   *
   * @param endIndex 単語の直後の位置
   */
  const flushWord = (endIndex: number) => {
    if (!word) return;
    const upper = word.toUpperCase();
    word = "";
    if (words.length < COMPOUND_SCAN_WORDS) {
      words.push(upper);
      if (words[0] === "CREATE" && COMPOUND_OBJECTS.has(upper)) compound = true;
    }
    if (!compound) return;
    const next = nextSignificant(sql, endIndex, mysql);
    const qualified =
      QUALIFIER_CHARS.has(previousSignificant(sql, wordStart)) || next === MEMBER_ACCESS;
    if (pendingEnd) {
      pendingEnd = false;
      if (END_SUFFIXES_WITHOUT_DEPTH.has(upper)) return;
      blocks.pop();
      if (upper === "CASE") return;
    }
    if (qualified) return;
    if (upper === "END") {
      const previous = previousSignificant(sql, wordStart);
      if (previous === "," || previous === "(") return;
      if (blocks.at(-1) !== "CASE" && IDENTIFIER_FOLLOWERS.has(next)) return;
      if (WORD_CHAR.test(next)) pendingEnd = true;
      else blocks.pop();
    } else if ((upper === "BEGIN" || upper === "CASE") && !IDENTIFIER_FOLLOWERS.has(next)) {
      blocks.push(upper);
    }
  };

  /**
   * ここまでの区間を 1 文として確定する。
   *
   * @param end 区間の終わり（`;` の位置か文字列の末尾）
   */
  const finish = (end: number) => {
    const raw = sql.slice(start, end);
    const leading = raw.length - raw.trimStart().length;
    const text = raw.trim();
    if (hasCode && text) {
      statements.push({ text, from: start + leading, to: start + leading + text.length });
    }
    start = end + 1;
    hasCode = false;
    words = [];
    compound = false;
    blocks = [];
    pendingEnd = false;
  };

  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i]!;
    const next = sql[i + 1] ?? "";
    switch (state) {
      case "normal":
        if (WORD_CHAR.test(ch)) {
          if (!word) wordStart = i;
          word += ch;
          hasCode = true;
          continue;
        }
        flushWord(i);
        if (ch === "'") {
          state = "single";
          hasCode = true;
        } else if (ch === '"') {
          state = "double";
          hasCode = true;
        } else if (ch === "`") {
          state = "backtick";
          hasCode = true;
        } else if (ch === "-" && next === "-" && (!mysql || /\s|^$/.test(sql[i + 2] ?? ""))) {
          state = "lineComment";
          i += 1;
        } else if (ch === "#" && mysql) {
          state = "lineComment";
        } else if (ch === "/" && next === "*") {
          if (sql[i + 2] === "!") hasCode = true;
          state = "blockComment";
          i += 1;
        } else if (ch === ";") {
          if (pendingEnd) {
            pendingEnd = false;
            blocks.pop();
          }
          if (!compound || blocks.length === 0) finish(i);
        } else if (!WHITESPACE.test(ch)) {
          hasCode = true;
        }
        break;
      case "single":
      case "double": {
        const quote = state === "single" ? "'" : '"';
        if (mysql && ch === "\\") {
          i += 1;
        } else if (ch === quote) {
          if (next === quote) i += 1;
          else state = "normal";
        }
        break;
      }
      case "backtick":
        if (ch === "`") {
          if (next === "`") i += 1;
          else state = "normal";
        }
        break;
      case "lineComment":
        if (ch === "\n") state = "normal";
        break;
      case "blockComment":
        if (ch === "*" && next === "/") {
          state = "normal";
          i += 1;
        }
        break;
    }
  }
  flushWord(sql.length);
  finish(sql.length);
  return statements;
}

/**
 * カーソル位置の文を返す。文の間の空白にカーソルがあれば直前の文、なければ直後の文を返す。
 *
 * @param statements 分けた文
 * @param cursor カーソルの位置
 * @returns 対象の文（文がなければ undefined）
 */
export function statementAt(statements: SqlStatement[], cursor: number): SqlStatement | undefined {
  const inside = statements.find((s) => s.from <= cursor && cursor <= s.to + 1);
  if (inside) return inside;
  const before = statements.filter((s) => s.to < cursor).at(-1);
  return before ?? statements.find((s) => s.from > cursor);
}
