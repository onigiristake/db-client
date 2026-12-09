import { describe, expect, it } from "vitest";
import { findRowKey, resolveKeyColumns } from "./rowKeys";

describe("findRowKey", () => {
  const rowKeys = [
    { connectionId: "c1", database: "shop", table: "history", columns: ["order_id", "version"] },
    { connectionId: "c2", database: "shop", table: "history", columns: ["id"] },
  ];

  it("接続・DB・テーブルが一致するものだけを返す", () => {
    expect(findRowKey(rowKeys, "c1", "shop", "history")).toEqual(["order_id", "version"]);
    expect(findRowKey(rowKeys, "c2", "shop", "history")).toEqual(["id"]);
    expect(findRowKey(rowKeys, "c1", "other", "history")).toBeNull();
    expect(findRowKey(rowKeys, "c1", "shop", "logs")).toBeNull();
  });
});

describe("resolveKeyColumns", () => {
  const names = ["order_id", "version", "memo", "id"];

  it("主キーがあれば選んだ列より優先する", () => {
    expect(resolveKeyColumns(["id"], ["order_id"], names)).toEqual({
      kind: "primary",
      columns: ["id"],
    });
  });

  it("主キーがなければ選んだ列を使う", () => {
    expect(resolveKeyColumns([], ["order_id", "version"], names)).toEqual({
      kind: "chosen",
      columns: ["order_id", "version"],
    });
  });

  it("どちらもなければ none にする", () => {
    expect(resolveKeyColumns([], null, names)).toEqual({ kind: "none" });
    expect(resolveKeyColumns([], [], names)).toEqual({ kind: "none" });
  });

  it("使う列が結果になければ、足りない列を返す", () => {
    expect(resolveKeyColumns([], ["order_id", "branch"], names)).toEqual({
      kind: "missing",
      source: "chosen",
      columns: ["order_id", "branch"],
      missing: ["branch"],
    });
    expect(resolveKeyColumns(["uid"], null, names)).toEqual({
      kind: "missing",
      source: "primary",
      columns: ["uid"],
      missing: ["uid"],
    });
  });
});
