import { describe, expect, it } from "vitest";
import {
  EMPTY_SCHEMA_SELECTION,
  isSelectAllKey,
  nextSchemaSelection,
  selectAllSchemaSelection,
  selectionModeOf,
  type SchemaSelection,
} from "./schemaSelection";

const VISIBLE = ["a", "b", "c", "d", "e"];

/**
 * テスト用の選択を作る。
 *
 * @param names 選んでいるテーブル名
 * @param anchor 起点のテーブル名
 * @param database DB 名
 * @returns 選択
 */
function selection(names: string[], anchor: string | null, database = "shop"): SchemaSelection {
  return { database, names: new Set(names), anchor };
}

/**
 * 選んでいるテーブル名を並べて返す。
 *
 * @param result 選択
 * @returns 名前順のテーブル名
 */
function namesOf(result: SchemaSelection): string[] {
  return [...result.names].sort();
}

describe("selectionModeOf", () => {
  const keys = { shiftKey: false, metaKey: false, ctrlKey: false };

  it("Shift は範囲、⌘ / Ctrl は追加・解除、修飾なしは単独にする", () => {
    expect(selectionModeOf({ ...keys, shiftKey: true }, "macos")).toBe("range");
    expect(selectionModeOf({ ...keys, metaKey: true }, "macos")).toBe("toggle");
    expect(selectionModeOf({ ...keys, ctrlKey: true }, "windows")).toBe("toggle");
    expect(selectionModeOf(keys, "macos")).toBe("single");
  });

  it("Windows などで ⌘（Win キー）だけを押したクリックは単独にする", () => {
    expect(selectionModeOf({ ...keys, metaKey: true }, "windows")).toBe("single");
  });

  it("macOS の Ctrl+クリックは右クリックの代わりなので、選択を変えない", () => {
    expect(selectionModeOf({ ...keys, ctrlKey: true }, "macos")).toBeNull();
    expect(selectionModeOf({ ...keys, ctrlKey: true, shiftKey: true }, "macos")).toBeNull();
    expect(selectionModeOf({ ...keys, ctrlKey: true, metaKey: true }, "macos")).toBeNull();
  });
});

describe("nextSchemaSelection", () => {
  it("修飾なしのクリックは、そのテーブルだけを選んで起点にする", () => {
    const result = nextSchemaSelection(selection(["a", "b"], "a"), "shop", "c", VISIBLE, "single");
    expect(namesOf(result)).toEqual(["c"]);
    expect(result.anchor).toBe("c");
  });

  it("追加・解除は今の選択に足し引きし、起点を移す", () => {
    const added = nextSchemaSelection(selection(["a"], "a"), "shop", "c", VISIBLE, "toggle");
    expect(namesOf(added)).toEqual(["a", "c"]);
    expect(added.anchor).toBe("c");
    const removed = nextSchemaSelection(added, "shop", "a", VISIBLE, "toggle");
    expect(namesOf(removed)).toEqual(["c"]);
  });

  it("範囲は起点から今回のテーブルまでを選び直し、起点は変えない", () => {
    const down = nextSchemaSelection(selection(["b", "e"], "b"), "shop", "d", VISIBLE, "range");
    expect(namesOf(down)).toEqual(["b", "c", "d"]);
    expect(down.anchor).toBe("b");
    const up = nextSchemaSelection(down, "shop", "a", VISIBLE, "range");
    expect(namesOf(up)).toEqual(["a", "b"]);
  });

  it("別の DB のテーブルは、修飾キーがあってもそれだけを選ぶ", () => {
    const current = selection(["a", "b"], "a");
    for (const mode of ["toggle", "range"] as const) {
      const result = nextSchemaSelection(current, "other", "x", ["x", "y"], mode);
      expect(result.database).toBe("other");
      expect(namesOf(result)).toEqual(["x"]);
    }
  });

  it("起点がないか表示中でなければ、範囲ではなくそのテーブルだけを選ぶ", () => {
    const fromEmpty = nextSchemaSelection(EMPTY_SCHEMA_SELECTION, "shop", "c", VISIBLE, "range");
    expect(namesOf(fromEmpty)).toEqual(["c"]);
    const hidden = nextSchemaSelection(selection(["z"], "z"), "shop", "c", VISIBLE, "range");
    expect(namesOf(hidden)).toEqual(["c"]);
    expect(hidden.anchor).toBe("c");
  });
});

describe("isSelectAllKey", () => {
  const keys = { shiftKey: false, altKey: false, metaKey: false, ctrlKey: false, key: "a" };

  it("macOS は ⌘A、Windows などは Ctrl+A を全選択にする", () => {
    expect(isSelectAllKey({ ...keys, metaKey: true }, "macos")).toBe(true);
    expect(isSelectAllKey({ ...keys, ctrlKey: true }, "windows")).toBe(true);
    expect(isSelectAllKey({ ...keys, metaKey: true, key: "A" }, "macos")).toBe(true);
  });

  it("OS の主な修飾キーでない組み合わせは全選択にしない", () => {
    expect(isSelectAllKey({ ...keys, ctrlKey: true }, "macos")).toBe(false);
    expect(isSelectAllKey({ ...keys, metaKey: true }, "windows")).toBe(false);
    expect(isSelectAllKey(keys, "macos")).toBe(false);
  });

  it("Shift・Option（Alt）を一緒に押したときと、A 以外のキーは全選択にしない", () => {
    expect(isSelectAllKey({ ...keys, metaKey: true, shiftKey: true }, "macos")).toBe(false);
    expect(isSelectAllKey({ ...keys, metaKey: true, altKey: true }, "macos")).toBe(false);
    expect(isSelectAllKey({ ...keys, metaKey: true, key: "c" }, "macos")).toBe(false);
  });
});

describe("selectAllSchemaSelection", () => {
  it("表示中のテーブルをすべて選び、同じ DB なら起点を引き継ぐ", () => {
    const result = selectAllSchemaSelection(selection(["b"], "b"), "shop", VISIBLE);
    expect(namesOf(result)).toEqual(VISIBLE);
    expect(result.anchor).toBe("b");
  });

  it("絞り込みで隠れているテーブルは選ばない", () => {
    const result = selectAllSchemaSelection(selection(["e"], "e"), "shop", ["a", "c"]);
    expect(namesOf(result)).toEqual(["a", "c"]);
  });

  it("別の DB の選択からは起点を引き継がない", () => {
    const result = selectAllSchemaSelection(selection(["a"], "a"), "other", ["x", "y"]);
    expect(result.database).toBe("other");
    expect(namesOf(result)).toEqual(["x", "y"]);
    expect(result.anchor).toBeNull();
  });
});
