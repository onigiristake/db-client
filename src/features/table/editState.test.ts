import { describe, expect, it } from "vitest";
import type { ColumnMeta } from "../../lib/ipc";
import {
  EMPTY_EDITS,
  addInsert,
  buildChangeSet,
  duplicateRows,
  hasChanges,
  removeInserts,
  setCell,
  setInsertCell,
  toEditedGridRows,
  toggleDeleted,
} from "./editState";

const columns: ColumnMeta[] = [
  { name: "id", typeName: "INT", numeric: true, binary: false, origin: null },
  { name: "name", typeName: "VARCHAR", numeric: false, binary: false, origin: null },
  { name: "memo", typeName: "TEXT", numeric: false, binary: false, origin: null },
];

const rows = [
  ["1", "apple", null],
  ["2", "pear", { kind: "longText" as const, preview: "...", length: 99999 }],
  [{ kind: "binary" as const, hex: "00", length: 1 }, "x", null],
];

const context = { database: "shop", table: "items", keyColumns: ["id"], columns, rows };

describe("editState", () => {
  it("元の値に戻すと変更から外れる", () => {
    let state = setCell(EMPTY_EDITS, 0, "name", "green apple", "apple");
    expect(hasChanges(state)).toBe(true);
    state = setCell(state, 0, "name", "apple", "apple");
    expect(hasChanges(state)).toBe(false);
    expect(state.updates).toEqual({});
  });

  it("削除予定は切り替えでき、すべて削除予定なら取り消す", () => {
    let state = toggleDeleted(EMPTY_EDITS, [1, 0]);
    expect(state.deleted).toEqual([0, 1]);
    state = toggleDeleted(state, [0, 1]);
    expect(state.deleted).toEqual([]);
  });

  it("追加行の値を書き換え、取り除ける", () => {
    let state = addInsert(addInsert(EMPTY_EDITS));
    state = setInsertCell(state, 1, "name", "melon");
    expect(state.inserts).toEqual([{}, { name: "melon" }]);
    state = removeInserts(state, [0]);
    expect(state.inserts).toEqual([{ name: "melon" }]);
  });

  it("削除・更新・追加の順で変更一覧を作り、削除予定の行の更新は含めない", () => {
    let state = setCell(EMPTY_EDITS, 0, "memo", "fresh", null);
    state = setCell(state, 1, "name", "PEAR", "pear");
    state = toggleDeleted(state, [1]);
    state = setInsertCell(addInsert(state), 0, "name", "kiwi");
    const changeSet = buildChangeSet(state, context);
    expect(changeSet.changes).toEqual([
      { kind: "delete", key: ["2"] },
      { kind: "update", key: ["1"], values: [{ column: "memo", value: "fresh" }] },
      { kind: "insert", values: [{ column: "name", value: "kiwi" }] },
    ]);
  });

  it("キーの値がバイナリなら変更一覧を作らない", () => {
    const state = setCell(EMPTY_EDITS, 2, "name", "y", "x");
    expect(() => buildChangeSet(state, context)).toThrow(/編集できません/);
  });

  it("キー列が結果にないときはエラーにする", () => {
    expect(() => buildChangeSet(EMPTY_EDITS, { ...context, keyColumns: ["missing"] })).toThrow();
  });
});

describe("duplicateRows", () => {
  const duplicateContext = { columns, rows, excludedColumns: new Set(["id"]) };

  it("値を入れない列を除いて写し、NULL は NULL のまま入れる", () => {
    expect(duplicateRows(EMPTY_EDITS, [0], duplicateContext)).toEqual({
      ok: true,
      state: { ...EMPTY_EDITS, inserts: [{ name: "apple", memo: null }] },
      added: 1,
    });
  });

  it("未適用の書き換えを反映した値で複製し、書き換えは残す", () => {
    const state = setCell(EMPTY_EDITS, 0, "name", "green apple", "apple");
    const result = duplicateRows(state, [0], duplicateContext);
    expect(result.ok && result.state.inserts).toEqual([{ name: "green apple", memo: null }]);
    expect(result.ok && result.state.updates).toEqual(state.updates);
  });

  it("追加行は入れてある値を、値を入れない列を除いて写す", () => {
    let state = setInsertCell(addInsert(EMPTY_EDITS), 0, "id", "9");
    state = setInsertCell(state, 0, "name", "kiwi");
    const result = duplicateRows(state, [rows.length], duplicateContext);
    expect(result.ok && result.state.inserts).toEqual([
      { id: "9", name: "kiwi" },
      { name: "kiwi" },
    ]);
  });

  it("値を入れる列に長い文字列やバイナリがあれば、何も足さない", () => {
    expect(duplicateRows(EMPTY_EDITS, [0, 1], duplicateContext)).toEqual({
      ok: false,
      row: 1,
      column: "memo",
    });
  });

  it("値を入れない列のバイナリは気にせず複製する", () => {
    const result = duplicateRows(EMPTY_EDITS, [2], duplicateContext);
    expect(result.ok && result.state.inserts).toEqual([{ name: "x", memo: null }]);
  });

  it("Object のプロパティと同じ名前の列も、元の値を写す", () => {
    const result = duplicateRows(EMPTY_EDITS, [0], {
      columns: [
        { name: "constructor", typeName: "TEXT", numeric: false, binary: false, origin: null },
      ],
      rows: [["c"]],
      excludedColumns: new Set<string>(),
    });
    expect(result.ok && result.state.inserts).toEqual([{ constructor: "c" }]);
  });

  it("選んだ順に末尾へ足す", () => {
    const result = duplicateRows(EMPTY_EDITS, [2, 0], duplicateContext);
    expect(result.ok && result.state.inserts).toEqual([
      { name: "x", memo: null },
      { name: "apple", memo: null },
    ]);
    expect(result.ok && result.added).toBe(2);
  });
});

describe("toEditedGridRows", () => {
  it("書き換え・削除予定・追加行を重ね、追加行は後ろに並べる", () => {
    let state = setCell(EMPTY_EDITS, 0, "name", "green apple", "apple");
    state = toggleDeleted(state, [1]);
    state = setInsertCell(addInsert(state), 0, "name", "kiwi");
    const grid = toEditedGridRows(rows, columns, state);
    expect(grid.map((row) => row.cells)).toEqual([
      ["1", "green apple", null],
      rows[1],
      rows[2],
      [null, "kiwi", null],
    ]);
    expect(grid.map((row) => row.status)).toEqual([undefined, "deleted", undefined, "added"]);
    expect([...grid[0]!.edited!]).toEqual([1]);
    expect([...grid[3]!.edited!]).toEqual([1]);
  });

  it("Object のプロパティと同じ名前の列を、書き換えたとみなさない", () => {
    const grid = toEditedGridRows(
      [["c"]],
      [{ name: "constructor", typeName: "TEXT", numeric: false, binary: false, origin: null }],
      addInsert(EMPTY_EDITS),
    );
    expect(grid.map((row) => row.cells)).toEqual([["c"], [null]]);
    expect(grid.map((row) => row.edited?.size)).toEqual([0, 0]);
  });
});
