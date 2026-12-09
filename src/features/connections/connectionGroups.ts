import type { ConnectionPlacement, ConnectionProfile } from "../../lib/ipc";

export const MAX_GROUP_NAME_CHARS = 50;

export interface ConnectionGroup {
  name: string | null;
  profiles: ConnectionProfile[];
}

/**
 * グループ名をそろえる。前後の空白を除き、空ならグループなし（null）にする。
 *
 * @param name 入力されたグループ名
 * @returns そろえたグループ名。グループなしは null
 */
export function normalizeGroupName(name: string | null | undefined): string | null {
  const trimmed = name?.trim() ?? "";
  return trimmed === "" ? null : trimmed;
}

/**
 * 接続を並びの順にグループへ分ける。グループの順は、そのグループの接続が最初に出てくる順にする。
 * グループなし（name が null）は、接続がなくてもいつも最後に置く（ドラッグでグループから外す先にするため）。
 *
 * @param profiles 並びの順の接続定義
 * @returns グループの一覧
 */
export function groupProfiles(profiles: readonly ConnectionProfile[]): ConnectionGroup[] {
  const named = new Map<string, ConnectionProfile[]>();
  const ungrouped: ConnectionProfile[] = [];
  for (const profile of profiles) {
    const name = normalizeGroupName(profile.group);
    if (name === null) {
      ungrouped.push(profile);
      continue;
    }
    const members = named.get(name);
    if (members) members.push(profile);
    else named.set(name, [profile]);
  }
  return [
    ...[...named].map(([name, members]) => ({ name, profiles: members })),
    { name: null, profiles: ungrouped },
  ];
}

/**
 * 数を範囲の中に収める。
 *
 * @param value 数
 * @param max 上限（下限は 0）
 * @returns 0 以上 max 以下の数
 */
function clampIndex(value: number, max: number): number {
  return Math.min(Math.max(value, 0), max);
}

/**
 * 接続を、指定したグループの指定した位置へ移す。同じグループの中なら並べ替えになる。
 * 移す先のグループがまだなければ、グループなしの前に作る。
 *
 * @param groups グループの一覧
 * @param id 移す接続定義の ID
 * @param target 移す先のグループ名（グループなしは null）
 * @param index 移す先のグループの中の位置（移す接続を除いて数える）
 * @returns 移したあとのグループの一覧。ID が見つからなければ元の一覧
 */
export function moveConnection(
  groups: readonly ConnectionGroup[],
  id: string,
  target: string | null,
  index: number,
): ConnectionGroup[] {
  const moving = groups.flatMap((group) => group.profiles).find((profile) => profile.id === id);
  if (!moving) return [...groups];
  let rest = groups.map((group) => ({
    ...group,
    profiles: group.profiles.filter((profile) => profile.id !== id),
  }));
  if (!rest.some((group) => group.name === target)) {
    const ungroupedAt = rest.findIndex((group) => group.name === null);
    const created = { name: target, profiles: [] };
    rest =
      ungroupedAt < 0
        ? [...rest, created]
        : [...rest.slice(0, ungroupedAt), created, ...rest.slice(ungroupedAt)];
  }
  return rest.map((group) => {
    if (group.name !== target) return group;
    const at = clampIndex(index, group.profiles.length);
    return {
      ...group,
      profiles: [
        ...group.profiles.slice(0, at),
        { ...moving, group: target },
        ...group.profiles.slice(at),
      ],
    };
  });
}

/**
 * 選んだ接続を、指定した名前のグループへまとめて移す。接続は今の並びの順のまま入れる。
 * グループがまだなければ、名前のあるグループの最後（グループなしの前）に作る。
 *
 * @param groups グループの一覧
 * @param name 移す先のグループ名
 * @param ids 移す接続定義の ID（見つからない ID は無視する）
 * @returns 移したあとのグループの一覧
 */
export function createGroup(
  groups: readonly ConnectionGroup[],
  name: string,
  ids: readonly string[],
): ConnectionGroup[] {
  const selected = new Set(ids);
  return groups
    .flatMap((group) => group.profiles)
    .filter((profile) => selected.has(profile.id))
    .reduce<ConnectionGroup[]>(
      (current, profile, index) => moveConnection(current, profile.id, name, index),
      [...groups],
    );
}

/**
 * 名前のあるグループを並べ替える。グループなしはいつも最後のままにする。
 *
 * @param groups グループの一覧
 * @param name 動かすグループ名
 * @param toIndex 名前のあるグループの中での新しい位置
 * @returns 並べ替えたグループの一覧。グループが見つからなければ元の一覧
 */
export function moveGroup(
  groups: readonly ConnectionGroup[],
  name: string,
  toIndex: number,
): ConnectionGroup[] {
  const named = groups.filter((group) => group.name !== null);
  const ungrouped = groups.filter((group) => group.name === null);
  const from = named.findIndex((group) => group.name === name);
  if (from < 0) return [...groups];
  const next = [...named];
  const [moved] = next.splice(from, 1);
  next.splice(clampIndex(toIndex, next.length), 0, moved!);
  return [...next, ...ungrouped];
}

/**
 * グループの一覧を、保存用の並べ方（並びの順の ID とグループ）にする。
 *
 * @param groups グループの一覧
 * @returns 並びの順の ID とグループ
 */
export function arrangement(groups: readonly ConnectionGroup[]): ConnectionPlacement[] {
  return groups.flatMap((group) =>
    group.profiles.map((profile) => ({ id: profile.id, group: group.name })),
  );
}
