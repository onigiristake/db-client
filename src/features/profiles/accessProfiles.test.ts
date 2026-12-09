import { describe, expect, it } from "vitest";
import type { AccessProfile } from "../../lib/ipc";
import {
  accessOf,
  dataEditDenial,
  newAccessProfile,
  profileNameProblem,
  profilesWithProblems,
  restrictedLabels,
  withDataEditUnlocked,
} from "./accessProfiles";

/**
 * テスト用のプロファイルを作る。
 *
 * @param id ID
 * @param name 名前
 * @param dataEdit テーブルデータの編集を禁止するか
 * @returns プロファイル
 */
function profile(id: string, name: string, dataEdit = false): AccessProfile {
  return { id, name, restrictions: { sqlWrite: true, schemaChange: false, dataEdit } };
}

describe("accessProfiles", () => {
  it("プロファイルなしは制限なし、見つからないプロファイルはすべて禁止にする", () => {
    const profiles = [profile("p", "書き込み禁止", true)];
    expect(accessOf({ accessProfileId: null }, profiles).restrictions).toEqual({
      sqlWrite: false,
      schemaChange: false,
      dataEdit: false,
    });
    const found = accessOf({ accessProfileId: "p" }, profiles);
    expect(found.profileName).toBe("書き込み禁止");
    expect(restrictedLabels(found.restrictions)).toEqual([
      "SQL での書き込み",
      "テーブルデータの編集",
    ]);
    expect(dataEditDenial(found)).toContain("書き込み禁止");
    expect(accessOf({ accessProfileId: "gone" }, profiles).restrictions).toEqual({
      sqlWrite: true,
      schemaChange: true,
      dataEdit: true,
    });
    expect(dataEditDenial(accessOf({}, profiles))).toBeNull();
  });

  it("名前の空・長すぎ・重なりを問題にする", () => {
    const others = [profile("a", "本番")];
    expect(profileNameProblem(" 検証 ", others)).toBeNull();
    expect(profileNameProblem("  ", others)).not.toBeNull();
    expect(profileNameProblem("あ".repeat(51), others)).not.toBeNull();
    expect(profileNameProblem(" 本番", others)).not.toBeNull();
    expect([...profilesWithProblems([profile("a", "本番"), profile("b", "本番")])]).toEqual([
      "a",
      "b",
    ]);
  });

  it("新しいプロファイルは名前が重ならないよう番号を付け、制限はすべて外しておく", () => {
    const first = newAccessProfile([]);
    expect(first.name).toBe("新しいプロファイル");
    expect(first.restrictions).toEqual({ sqlWrite: false, schemaChange: false, dataEdit: false });
    expect(newAccessProfile([first]).name).toBe("新しいプロファイル 2");
  });

  it("一時的に解除しているときだけ、テーブルデータの編集の禁止を外す", () => {
    const access = accessOf({ accessProfileId: "p" }, [profile("p", "読み取り専用", true)]);
    expect(withDataEditUnlocked(access, false)).toBe(access);
    const unlocked = withDataEditUnlocked(access, true);
    expect(unlocked.restrictions).toEqual({ sqlWrite: true, schemaChange: false, dataEdit: false });
    expect(unlocked.profileName).toBe("読み取り専用");
    expect(dataEditDenial(unlocked)).toBeNull();
  });
});
