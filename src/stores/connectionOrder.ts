import type { ConnectionPlacement } from "../lib/ipc";

/**
 * ID の並びの順に並べる。並びにないものは元の順のまま後ろに残す。
 *
 * @param items ID を持つ要素の一覧
 * @param ids 新しい順の ID
 * @returns 並べ替えた新しい一覧
 */
export function orderByIds<T extends { id: string }>(
  items: readonly T[],
  ids: readonly string[],
): T[] {
  const position = new Map(ids.map((id, index) => [id, index]));
  const rank = (item: T) => position.get(item.id) ?? ids.length;
  return [...items].sort((a, b) => rank(a) - rank(b));
}

/**
 * 並べ方（並びの順の ID とグループ）を一覧に当てる。並べ方にない要素は、元の順のまま後ろに残し、グループも変えない。
 *
 * @param items ID とグループを持つ要素の一覧
 * @param placements 新しい順の ID とグループ
 * @returns 並べ替えて、グループを付け直した新しい一覧
 */
export function applyPlacements<T extends { id: string; group?: string | null }>(
  items: readonly T[],
  placements: readonly ConnectionPlacement[],
): T[] {
  const groups = new Map(placements.map((placement) => [placement.id, placement.group]));
  return orderByIds(
    items,
    placements.map((placement) => placement.id),
  ).map((item) => (groups.has(item.id) ? { ...item, group: groups.get(item.id) ?? null } : item));
}
