import { describe, expect, it } from "vitest";
import type { ColumnMeta, ColumnOrigin } from "../../lib/ipc";
import { isRerunnable, resultSource, sourceTables } from "./resultTarget";

/**
 * テスト用の列を作る。
 *
 * @param name 結果の列名
 * @param origin 出どころ（式の列なら null）
 * @returns 列
 */
function column(name: string, origin: Partial<ColumnOrigin> | null): ColumnMeta {
  return {
    name,
    typeName: "INT",
    numeric: true,
    binary: false,
    origin: origin && {
      database: "shop",
      table: "history",
      tableAlias: "history",
      column: name,
      ...origin,
    },
  };
}

describe("sourceTables", () => {
  it.each([
    ["SELECT * FROM history WHERE order_id = 19", ["history"]],
    ["SELECT * FROM shop.`history` WHERE id IN (1, 2, 3) ORDER BY a, b", ["history"]],
    ["SELECT * FROM history WHERE id IN (SELECT id FROM other WHERE x = 1)", ["history"]],
    ["SELECT * FROM (SELECT a, b FROM history WHERE c IN (1, 2)) h", ["history"]],
    ["WITH h AS (SELECT * FROM history) SELECT * FROM h", ["h"]],
    ["SELECT a, b FROM history GROUP BY a, b", ["history"]],
    ["SELECT 'x JOIN y, z' AS s FROM history", ["history"]],
    ["SELECT * FROM `join` LIMIT 10, 20", ["join"]],
    ["SELECT 1", []],
  ])("ひとつのテーブルから読む: %s", (sql, expected) => {
    expect(sourceTables(sql, "mysql")).toEqual(expected);
  });

  it.each([
    "SELECT h.* FROM history h JOIN other o ON o.id = h.id",
    "SELECT * FROM history a STRAIGHT_JOIN history b",
    "SELECT * FROM history a, history b",
    "SELECT id FROM history UNION ALL SELECT id FROM other",
    "SELECT id FROM history EXCEPT SELECT id FROM other",
    "SELECT * FROM (SELECT * FROM history) a, history b",
    "SELECT * FROM history WHERE id IN (SELECT id FROM a, b)",
  ])("複数のテーブルから読む: %s", (sql) => {
    expect(sourceTables(sql, "mysql")).toBeNull();
  });
});

describe("resultSource", () => {
  const sql = "SELECT * FROM history";

  it("同じテーブルの列だけなら、元の列名で編集できる", () => {
    expect(resultSource([column("id", {}), column("n", { column: "name" })], sql, "mysql")).toEqual(
      { ok: true, database: "shop", table: "history", columnNames: ["id", "name"] },
    );
  });

  it("式の列を含めば閲覧のみ", () => {
    const result = resultSource([column("id", {}), column("total", null)], sql, "mysql");
    expect(result.ok).toBe(false);
  });

  it("別のテーブルや別名の列を含めば閲覧のみ", () => {
    for (const other of [{ table: "other" }, { tableAlias: "b" }, { database: "logs" }]) {
      const result = resultSource([column("id", {}), column("x", other)], sql, "mysql");
      expect(result.ok).toBe(false);
    }
  });

  it("同じ列が重なれば閲覧のみ", () => {
    const result = resultSource([column("id", {}), column("id2", { column: "id" })], sql, "mysql");
    expect(result.ok).toBe(false);
  });

  it("SQL が結合なら閲覧のみ", () => {
    const result = resultSource(
      [column("id", {})],
      "SELECT a.id FROM history a, history b",
      "sqlite",
    );
    expect(result.ok).toBe(false);
  });

  it("ビューや WITH の名前を通して読んでいれば閲覧のみ", () => {
    for (const viaName of [
      "SELECT * FROM history_view",
      "WITH h AS (SELECT * FROM history) SELECT * FROM h",
    ]) {
      expect(resultSource([column("id", {})], viaName, "sqlite").ok).toBe(false);
    }
  });

  it("FROM 句のサブクエリや修飾・大文字小文字の違いは、同じテーブルを読んでいるとみなす", () => {
    for (const direct of [
      "SELECT * FROM (SELECT * FROM history WHERE id > 1) h",
      "SELECT * FROM shop.HISTORY",
    ]) {
      expect(resultSource([column("id", {})], direct, "mysql").ok).toBe(true);
    }
  });

  it("列がなければ閲覧のみ", () => {
    expect(resultSource([], sql, "mysql").ok).toBe(false);
  });
});

describe("isRerunnable", () => {
  it.each([
    ["SELECT 1", true],
    ["  -- c\n  with x as (select 1) select * from x", true],
    ["WITH RECURSIVE x(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM x) SELECT * FROM x", true],
    ["(SELECT 1) UNION (SELECT 2)", true],
    ["WITH x AS (SELECT 1) DELETE FROM t RETURNING *", false],
    ["WITH x AS (SELECT 1) UPDATE t SET a = 1 RETURNING *", false],
    ["CALL proc()", false],
    ["SHOW TABLES", false],
    ["", false],
  ])("%s → %s", (sql, expected) => {
    expect(isRerunnable(sql, "mysql")).toBe(expected);
  });
});
