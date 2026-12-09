import { describe, expect, it } from "vitest";
import { quoteIdent, selectSql } from "./selectSql";

describe("quoteIdent", () => {
  it("MySQL はバッククォート、SQLite はダブルクォートで囲み、中の引用符は重ねる", () => {
    expect(quoteIdent("users", "mysql")).toBe("`users`");
    expect(quoteIdent("a`b", "mysql")).toBe("`a``b`");
    expect(quoteIdent("users", "sqlite")).toBe('"users"');
    expect(quoteIdent('a"b', "sqlite")).toBe('"a""b"');
  });
});

describe("selectSql", () => {
  it("テーブル 1 つなら、DB 名付きで先頭から 100 件の SELECT 文を作る", () => {
    expect(selectSql("shop", ["users"], "mysql")).toBe("SELECT *\nFROM `shop`.`users`\nLIMIT 100;");
    expect(selectSql("main", ["users"], "sqlite")).toBe(
      'SELECT *\nFROM "main"."users"\nLIMIT 100;',
    );
  });

  it("複数のテーブルは、渡した順に空行で区切って並べる", () => {
    expect(selectSql("shop", ["users", "orders"], "mysql")).toBe(
      "SELECT *\nFROM `shop`.`users`\nLIMIT 100;\n\nSELECT *\nFROM `shop`.`orders`\nLIMIT 100;",
    );
  });

  it("テーブルがなければ空の文字列を返す", () => {
    expect(selectSql("shop", [], "mysql")).toBe("");
  });
});
