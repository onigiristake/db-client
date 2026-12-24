import { describe, expect, it } from "vitest";
import type { CellValue, ColumnMeta } from "../../lib/ipc";
import { nextSort, sortRows } from "./sortRows";

const NUMERIC: ColumnMeta = {
  name: "n",
  typeName: "DECIMAL",
  numeric: true,
  binary: false,
  origin: null,
};
const TEXT: ColumnMeta = { ...NUMERIC, name: "t", typeName: "VARCHAR", numeric: false };
const UNTYPED: ColumnMeta = { ...TEXT, name: "COUNT(*)", typeName: "" };

/**
 * 1 列だけの行を並べ替え、並んだ値を返す。
 *
 * @param column 列
 * @param values 値
 * @param descending 降順か
 * @returns 並べ替えた値
 */
function sorted(column: ColumnMeta, values: CellValue[], descending = false): CellValue[] {
  const rows = values.map((value) => [value]);
  return sortRows(rows, [column], { index: 0, descending }).map((row) => row[0]!);
}

describe("sortRows", () => {
  it("数値の列は数値として並べる", () => {
    expect(sorted(NUMERIC, ["10", "9", "-2", "0", "-10", "1.5", "1.25", "0.05"])).toEqual([
      "-10",
      "-2",
      "0",
      "0.05",
      "1.25",
      "1.5",
      "9",
      "10",
    ]);
    expect(sorted(NUMERIC, ["2e3", "1999", "1e-7", "2001"])).toEqual([
      "1e-7",
      "1999",
      "2e3",
      "2001",
    ]);
  });

  it("桁の大きい整数を桁落ちさせずに並べる", () => {
    expect(sorted(NUMERIC, ["9007199254740993", "9007199254740992", "9007199254740994"])).toEqual([
      "9007199254740992",
      "9007199254740993",
      "9007199254740994",
    ]);
  });

  it("数値でない値は数値の後ろに置く", () => {
    expect(sorted(NUMERIC, ["abc", "", "2", ".", "1"])).toEqual(["1", "2", "", ".", "abc"]);
  });

  it("文字列の列は文字列として、型名のない列は数値として並べる", () => {
    expect(sorted(TEXT, ["9", "10"])).toEqual(["10", "9"]);
    expect(sorted(UNTYPED, ["10", "9"])).toEqual(["9", "10"]);
  });

  it("NULL は昇順で先頭、降順で末尾に置く", () => {
    expect(sorted(NUMERIC, ["1", null, "2"])).toEqual([null, "1", "2"]);
    expect(sorted(NUMERIC, ["1", null, "2"], true)).toEqual(["2", "1", null]);
  });

  it("長い文字列とバイナリも並べる", () => {
    const long: CellValue = { kind: "longText", preview: "b", length: 30_000 };
    const binary: CellValue = { kind: "binary", hex: "00ff", length: 2 };
    expect(sorted(TEXT, [binary, "c", long, "a"])).toEqual(["a", long, "c", binary]);
  });

  it("同じ値の行は、昇順でも降順でも元の順を保つ", () => {
    const rows = [
      ["1", "a"],
      ["2", "b"],
      ["1.0", "c"],
    ];
    const names = (descending: boolean) =>
      sortRows(rows, [NUMERIC, TEXT], { index: 0, descending }).map((row) => row[1]);
    expect(names(false)).toEqual(["a", "c", "b"]);
    expect(names(true)).toEqual(["b", "a", "c"]);
  });

  it("元の配列を変えず、並べ替えなし・列がないときは同じ配列を返す", () => {
    const rows = [["2"], ["1"]];
    sortRows(rows, [NUMERIC], { index: 0, descending: false });
    expect(rows).toEqual([["2"], ["1"]]);
    expect(sortRows(rows, [NUMERIC], null)).toBe(rows);
    expect(sortRows(rows, [NUMERIC], { index: 5, descending: false })).toBe(rows);
  });
});

describe("nextSort", () => {
  it("昇順・降順・なしの順に変わり、別の列では昇順から始まる", () => {
    const ascending = nextSort(null, 1);
    expect(ascending).toEqual({ index: 1, descending: false });
    const descending = nextSort(ascending, 1);
    expect(descending).toEqual({ index: 1, descending: true });
    expect(nextSort(descending, 1)).toBeNull();
    expect(nextSort(descending, 0)).toEqual({ index: 0, descending: false });
  });
});
