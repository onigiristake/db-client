import { describe, expect, it } from "vitest";
import { sqlTokens } from "./sqlTokens";

/**
 * 語と記号の文字だけを並べる。
 *
 * @param sql SQL
 * @param dialect 方言
 * @returns 各トークンの文字
 */
const texts = (sql: string, dialect: "mysql" | "sqlite" = "mysql") =>
  sqlTokens(sql, dialect).map((token) => token.text);

describe("sqlTokens", () => {
  it("語・記号・引用に分け、空白とコメントを捨てる", () => {
    expect(texts("SELECT a, `b c` FROM t -- x\nWHERE s = 'it''s' /* JOIN */ # y\n;")).toEqual([
      "SELECT",
      "a",
      ",",
      "`b c`",
      "FROM",
      "t",
      "WHERE",
      "s",
      "=",
      "'it''s'",
      ";",
    ]);
  });

  it("引用の中の語は解釈しない", () => {
    const tokens = sqlTokens(`SELECT 'a JOIN b', "x UNION y" FROM t`, "sqlite");
    expect(tokens.filter((token) => token.kind === "word").map((token) => token.text)).toEqual([
      "SELECT",
      "FROM",
      "t",
    ]);
  });

  it("MySQL では文字列中のバックスラッシュを読み飛ばす", () => {
    expect(texts("SELECT 'a\\'b', c")).toEqual(["SELECT", "'a\\'b'", ",", "c"]);
  });

  it("MySQL の実行可能コメントの中身はコードとして読む", () => {
    expect(texts("SELECT /*!40001 SQL_NO_CACHE */ a FROM t")).toEqual([
      "SELECT",
      "SQL_NO_CACHE",
      "a",
      "FROM",
      "t",
    ]);
  });

  it("ASCII 以外の文字の識別子を 1 つの語にし、全角の空白は区切りにする", () => {
    expect(texts("SELECT 金額 FROM 注文履歴　WHERE x = 1")).toEqual([
      "SELECT",
      "金額",
      "FROM",
      "注文履歴",
      "WHERE",
      "x",
      "=",
      "1",
    ]);
  });

  it("SQLite では -- の直後に空白がなくてもコメントにする", () => {
    expect(texts("SELECT a --b\nFROM t", "sqlite")).toEqual(["SELECT", "a", "FROM", "t"]);
  });

  it("閉じていない引用やコメントは末尾まで読む", () => {
    expect(texts("SELECT 'abc")).toEqual(["SELECT", "'abc"]);
    expect(texts("SELECT a /* x")).toEqual(["SELECT", "a"]);
  });
});
