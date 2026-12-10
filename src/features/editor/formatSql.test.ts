import { describe, expect, it } from "vitest";
import { formatSqlText, formatTarget } from "./formatSql";

const UPPER = { keywordCase: "upper", indent: "spaces2" } as const;

describe("formatTarget", () => {
  const doc = "select 1;\n  select a from t where b = 1;\n";

  it("選んでいなければ、カーソルのある 1 文を対象にする", () => {
    const cursor = doc.indexOf("from");
    expect(formatTarget(doc, { from: cursor, to: cursor, head: cursor }, "mysql")).toEqual({
      from: doc.indexOf("select a"),
      to: doc.indexOf(";", doc.indexOf("select a")),
      text: "select a from t where b = 1",
    });
  });

  it("選んでいれば、前後の空白を除いた範囲を対象にする", () => {
    const from = doc.indexOf("\n");
    const to = doc.length;
    expect(formatTarget(doc, { from, to, head: to }, "mysql")).toEqual({
      from: doc.indexOf("select a"),
      to: doc.length - 1,
      text: "select a from t where b = 1;",
    });
    expect(formatTarget("   ", { from: 0, to: 3, head: 3 }, "mysql")).toBeNull();
    expect(formatTarget("", { from: 0, to: 0, head: 0 }, "mysql")).toBeNull();
  });
});

describe("formatSqlText", () => {
  it("予約語の書き方と字下げを設定に合わせる", () => {
    const sql = "select a, b from t where c = 1";
    expect(formatSqlText(sql, "mysql", UPPER)).toBe("SELECT\n  a,\n  b\nFROM\n  t\nWHERE\n  c = 1");
    expect(formatSqlText(sql, "mysql", { keywordCase: "lower", indent: "spaces4" })).toBe(
      "select\n    a,\n    b\nfrom\n    t\nwhere\n    c = 1",
    );
    expect(formatSqlText(sql, "sqlite", { keywordCase: "preserve", indent: "tab" })).toBe(
      "select\n\ta,\n\tb\nfrom\n\tt\nwhere\n\tc = 1",
    );
    expect(formatSqlText(sql, "mysql", { keywordCase: "upper", indent: "none" })).toBe(
      "SELECT\na,\nb\nFROM\nt\nWHERE\nc = 1",
    );
  });

  it("構文を読めない SQL ではエラーにする", () => {
    expect(() => formatSqlText("select 'unterminated", "mysql", UPPER)).toThrow();
  });
});
