import { describe, expect, it } from "vitest";
import type { ConnectionProfile } from "../../lib/ipc";
import { emptyProfile } from "../../stores/connections";
import {
  arrangement,
  createGroup,
  groupProfiles,
  moveConnection,
  moveGroup,
  normalizeGroupName,
} from "./connectionGroups";

/**
 * テスト用の接続定義を作る。
 *
 * @param id 接続定義の ID
 * @param group グループ名
 * @returns 接続定義
 */
function profile(id: string, group: string | null = null): ConnectionProfile {
  return { ...emptyProfile(), id, name: id, group };
}

/**
 * グループの一覧を、グループ名と ID の並びにする。
 *
 * @param groups グループの一覧
 * @returns グループ名と ID の並び
 */
function shape(groups: ReturnType<typeof groupProfiles>) {
  return groups.map((group) => [group.name, group.profiles.map((p) => p.id)]);
}

describe("connectionGroups", () => {
  it("グループ名は前後の空白を除き、空ならグループなしにする", () => {
    expect(normalizeGroupName("  本番 ")).toBe("本番");
    expect(normalizeGroupName("   ")).toBeNull();
    expect(normalizeGroupName(undefined)).toBeNull();
  });

  it("最初に出てくる順にグループへ分け、グループなしはいつも最後に置く", () => {
    const groups = groupProfiles([
      profile("a", "検証"),
      profile("b"),
      profile("c", "本番"),
      profile("d", "検証"),
    ]);
    expect(shape(groups)).toEqual([
      ["検証", ["a", "d"]],
      ["本番", ["c"]],
      [null, ["b"]],
    ]);
    expect(shape(groupProfiles([profile("a", "本番")]))).toEqual([
      ["本番", ["a"]],
      [null, []],
    ]);
  });

  it("接続を同じグループの中で並べ替え、別のグループへ移すとグループも変える", () => {
    const groups = groupProfiles([profile("a", "本番"), profile("b", "本番"), profile("c")]);
    expect(shape(moveConnection(groups, "b", "本番", 0))).toEqual([
      ["本番", ["b", "a"]],
      [null, ["c"]],
    ]);
    const moved = moveConnection(groups, "c", "本番", 1);
    expect(shape(moved)).toEqual([
      ["本番", ["a", "c", "b"]],
      [null, []],
    ]);
    expect(moved[0]!.profiles[1]!.group).toBe("本番");
    expect(shape(moveConnection(groups, "a", null, 99))).toEqual([
      ["本番", ["b"]],
      [null, ["c", "a"]],
    ]);
    expect(shape(moveConnection(groups, "a", "新規", 0))).toEqual([
      ["本番", ["b"]],
      ["新規", ["a"]],
      [null, ["c"]],
    ]);
    expect(shape(moveConnection(groups, "unknown", "本番", 0))).toEqual(shape(groups));
  });

  it("名前のあるグループを並べ替え、グループなしは最後のままにする", () => {
    const groups = groupProfiles([profile("a", "A"), profile("b", "B"), profile("c", "C")]);
    expect(shape(moveGroup(groups, "C", 0)).map(([name]) => name)).toEqual(["C", "A", "B", null]);
    expect(shape(moveGroup(groups, "A", 99)).map(([name]) => name)).toEqual(["B", "C", "A", null]);
    expect(shape(moveGroup(groups, "none", 0))).toEqual(shape(groups));
  });

  it("選んだ接続を、並びの順のまま新しいグループへまとめて移す", () => {
    const groups = groupProfiles([profile("a", "本番"), profile("b"), profile("c", "検証")]);
    expect(arrangement(createGroup(groups, "新規", ["c", "a", "unknown"]))).toEqual([
      { id: "a", group: "新規" },
      { id: "c", group: "新規" },
      { id: "b", group: null },
    ]);
    expect(arrangement(createGroup(groups, "新規", []))).toEqual(arrangement(groups));
  });

  it("保存用の並べ方は、グループの順に ID とグループ名を並べる", () => {
    const groups = groupProfiles([profile("a"), profile("b", "本番")]);
    expect(arrangement(groups)).toEqual([
      { id: "b", group: "本番" },
      { id: "a", group: null },
    ]);
  });
});
