import type { AccessProfile, ConnectionProfile, Restrictions } from "../../lib/ipc";
import { newId } from "../../lib/id";

export const MAX_PROFILE_NAME_CHARS = 50;
const NEW_PROFILE_NAME = "新しいプロファイル";
const MISSING_PROFILE_NAME = "（見つからないプロファイル）";
const NO_RESTRICTIONS: Restrictions = { sqlWrite: false, schemaChange: false, dataEdit: false };
const ALL_RESTRICTIONS: Restrictions = { sqlWrite: true, schemaChange: true, dataEdit: true };

export const RESTRICTION_ITEMS: readonly {
  key: keyof Restrictions;
  label: string;
  detail: string;
}[] = [
  {
    key: "sqlWrite",
    label: "SQL での書き込み",
    detail: "INSERT・UPDATE・DELETE など、データを変える SQL を実行できなくする",
  },
  {
    key: "schemaChange",
    label: "スキーマの変更",
    detail: "CREATE・ALTER・DROP・TRUNCATE など、テーブルの作りを変える SQL を実行できなくする",
  },
  {
    key: "dataEdit",
    label: "テーブルデータの編集",
    detail: "テーブルのタブとクエリの結果での、セル編集・行の追加・削除・複製をできなくする",
  },
];

export interface Access {
  profileName: string | null;
  restrictions: Restrictions;
}

/**
 * 接続に効いている制限を求める。プロファイルなしは制限なし、見つからないプロファイルはすべて禁止にする（アプリ本体と同じ扱い）。
 *
 * @param connection 接続定義
 * @param profiles 設定のプロファイル
 * @returns プロファイル名と制限
 */
export function accessOf(
  connection: Pick<ConnectionProfile, "accessProfileId">,
  profiles: readonly AccessProfile[],
): Access {
  const id = connection.accessProfileId;
  if (!id) return { profileName: null, restrictions: NO_RESTRICTIONS };
  const profile = profiles.find((item) => item.id === id);
  return profile
    ? { profileName: profile.name, restrictions: profile.restrictions }
    : { profileName: MISSING_PROFILE_NAME, restrictions: ALL_RESTRICTIONS };
}

/**
 * 禁止している機能の名前を返す。
 *
 * @param restrictions 制限
 * @returns 禁止している機能の名前（なければ空）
 */
export function restrictedLabels(restrictions: Restrictions): string[] {
  return RESTRICTION_ITEMS.filter((item) => restrictions[item.key]).map((item) => item.label);
}

/**
 * 接続中に一時的に解除した分を反映した制限を返す。解除中なら、テーブルデータの編集の禁止だけを外す（ほかの制限はそのまま）。
 *
 * @param access プロファイルから求めた制限
 * @param dataEditUnlocked テーブルデータの編集の禁止を一時的に解除しているか
 * @returns 実際に効いている制限
 */
export function withDataEditUnlocked(access: Access, dataEditUnlocked: boolean): Access {
  if (!dataEditUnlocked || !access.restrictions.dataEdit) return access;
  return { ...access, restrictions: { ...access.restrictions, dataEdit: false } };
}

/**
 * テーブルデータの編集が禁止されていれば、その理由を返す。接続情報から一時的に許可できることも添える。
 *
 * @param access 接続に効いている制限
 * @returns 理由。禁止されていなければ null
 */
export function dataEditDenial(access: Access): string | null {
  return access.restrictions.dataEdit
    ? `プロファイル「${access.profileName ?? ""}」では、テーブルデータの編集はできません（接続情報から、この接続の間だけ許可できます）`
    : null;
}

/**
 * プロファイル名の問題を返す。名前は前後の空白を除いて比べる。
 *
 * @param name 入力された名前
 * @param others ほかのプロファイル
 * @returns 問題。なければ null
 */
export function profileNameProblem(name: string, others: readonly AccessProfile[]): string | null {
  const trimmed = name.trim();
  if (trimmed === "") return "名前を入力してください";
  if ([...trimmed].length > MAX_PROFILE_NAME_CHARS) {
    return `名前は ${MAX_PROFILE_NAME_CHARS} 文字以内にしてください`;
  }
  if (others.some((other) => other.name.trim() === trimmed)) {
    return "同じ名前のプロファイルがあります";
  }
  return null;
}

/**
 * 名前に問題のあるプロファイルの ID を返す。
 *
 * @param profiles プロファイルの一覧
 * @returns 問題のあるプロファイルの ID
 */
export function profilesWithProblems(profiles: readonly AccessProfile[]): Set<string> {
  return new Set(
    profiles
      .filter(
        (profile) =>
          profileNameProblem(
            profile.name,
            profiles.filter((other) => other.id !== profile.id),
          ) !== null,
      )
      .map((profile) => profile.id),
  );
}

/**
 * 新しいプロファイルを作る。名前は今ある名前と重ならないよう番号を付け、制限はすべて外しておく。
 *
 * @param existing 今あるプロファイル
 * @returns 新しいプロファイル
 */
export function newAccessProfile(existing: readonly AccessProfile[]): AccessProfile {
  const names = new Set(existing.map((profile) => profile.name.trim()));
  let name = NEW_PROFILE_NAME;
  for (let number = 2; names.has(name); number += 1) name = `${NEW_PROFILE_NAME} ${number}`;
  return { id: newId(), name, restrictions: { ...NO_RESTRICTIONS } };
}
