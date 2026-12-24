import { describe, expect, it } from "vitest";
import type { ColumnMeta } from "../../lib/ipc";
import { MAX_COLUMN_WIDTH, MIN_COLUMN_WIDTH, headerWidth } from "./columnWidth";

/**
 * テスト用の列を作る。
 *
 * @param name 列名
 * @param typeName 型名
 * @returns 列
 */
function column(name: string, typeName: string): ColumnMeta {
  return { name, typeName, numeric: false, binary: false, origin: null };
}

describe("headerWidth", () => {
  it("列名と型名のどちらが長くなっても広がる", () => {
    const base = headerWidth(column("name", "TEXT"));
    expect(headerWidth(column("customer_name", "TEXT"))).toBeGreaterThan(base);
    expect(headerWidth(column("name", "TIMESTAMP"))).toBeGreaterThan(base);
  });

  it("全角の列名は、同じ文字数の半角より広くする", () => {
    expect(headerWidth(column("契約書番号", "INT"))).toBeGreaterThan(
      headerWidth(column("abcde", "INT")),
    );
    expect(headerWidth(column("ｹｲﾔｸ", "INT"))).toBe(headerWidth(column("abcd", "INT")));
  });

  it("下限と上限に収める", () => {
    expect(headerWidth(column("a", ""))).toBe(MIN_COLUMN_WIDTH);
    expect(headerWidth(column("a".repeat(200), "TEXT"))).toBe(MAX_COLUMN_WIDTH);
  });
});
