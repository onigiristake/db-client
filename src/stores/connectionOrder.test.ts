import { describe, expect, it } from "vitest";
import { applyPlacements, orderByIds } from "./connectionOrder";

/**
 * テスト用の要素を作る。
 *
 * @param ids 要素の ID
 * @returns ID だけを持つ要素の一覧
 */
function items(...ids: string[]) {
  return ids.map((id) => ({ id }));
}

describe("orderByIds", () => {
  it("ID の並びの順に並べ、元の一覧は変えない", () => {
    const original = items("a", "b", "c");
    expect(orderByIds(original, ["c", "a", "b"]).map((item) => item.id)).toEqual(["c", "a", "b"]);
    expect(original.map((item) => item.id)).toEqual(["a", "b", "c"]);
  });

  it("並びにないものは元の順のまま後ろに残す", () => {
    expect(orderByIds(items("a", "b", "c", "d"), ["c"]).map((item) => item.id)).toEqual([
      "c",
      "a",
      "b",
      "d",
    ]);
  });

  it("並べ方に合わせて並べ、グループを付け直す。並べ方にないものは後ろにそのまま残す", () => {
    const original = [
      { id: "a", group: null },
      { id: "b", group: "本番" },
      { id: "c", group: "検証" },
    ];
    expect(
      applyPlacements(original, [
        { id: "b", group: null },
        { id: "a", group: "本番" },
      ]),
    ).toEqual([
      { id: "b", group: null },
      { id: "a", group: "本番" },
      { id: "c", group: "検証" },
    ]);
    expect(original[0]!.group).toBeNull();
  });
});
