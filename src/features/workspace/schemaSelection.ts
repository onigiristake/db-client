import { isPrimaryModifier, type ModifierKeys } from "../../lib/platformKeys";
import { MACOS_PLATFORM } from "../../stores/appearance";

export interface SchemaSelection {
  database: string | null;
  names: ReadonlySet<string>;
  anchor: string | null;
}

export interface SelectionModifiers extends ModifierKeys {
  shiftKey: boolean;
}

export interface SelectAllKeyEvent extends SelectionModifiers {
  altKey: boolean;
  key: string;
}

export type SelectionMode = "single" | "toggle" | "range";

export const EMPTY_SCHEMA_SELECTION: SchemaSelection = {
  database: null,
  names: new Set(),
  anchor: null,
};

/**
 * クリックの修飾キーから選び方を決める。Shift は範囲、OS の主な修飾キー（⌘ / Ctrl）は追加・解除にする。
 * macOS の Ctrl+クリックは右クリックの代わりなので、選択を変えない。
 *
 * @param event 押されている修飾キー
 * @param platform OS の種類（`app_info` の platform）
 * @returns 選び方。選択を変えないときは null
 */
export function selectionModeOf(
  event: SelectionModifiers,
  platform: string | null,
): SelectionMode | null {
  if (platform === MACOS_PLATFORM && event.ctrlKey) return null;
  if (event.shiftKey) return "range";
  return isPrimaryModifier(event, platform) ? "toggle" : "single";
}

/**
 * テーブルをクリックした後の選択を返す。選べるのは 1 つの DB の中だけで、別の DB のテーブルをクリックしたら
 * そのテーブルだけを選ぶ。範囲は表示中の並びで、起点から今回のテーブルまでを選び直す。起点が表示中の並びにないときは
 * そのテーブルだけを選ぶ。
 *
 * @param current 今の選択
 * @param database クリックしたテーブルの DB 名
 * @param name クリックしたテーブル名
 * @param visibleNames その DB で表示中のテーブル名（表示順）
 * @param mode 選び方
 * @returns 新しい選択
 */
export function nextSchemaSelection(
  current: SchemaSelection,
  database: string,
  name: string,
  visibleNames: readonly string[],
  mode: SelectionMode,
): SchemaSelection {
  const single: SchemaSelection = { database, names: new Set([name]), anchor: name };
  if (current.database !== database || mode === "single") return single;
  if (mode === "toggle") {
    const names = new Set(current.names);
    if (names.has(name)) names.delete(name);
    else names.add(name);
    return { database, names, anchor: name };
  }
  const from = current.anchor === null ? -1 : visibleNames.indexOf(current.anchor);
  const to = visibleNames.indexOf(name);
  if (from < 0 || to < 0) return single;
  const [start, end] = from <= to ? [from, to] : [to, from];
  return {
    database,
    names: new Set(visibleNames.slice(start, end + 1)),
    anchor: current.anchor,
  };
}

/**
 * 全選択のキー（macOS は ⌘A、それ以外は Ctrl+A）かを返す。Shift・Option（Alt）を一緒に押しているときは false。
 *
 * @param event 押されたキーと修飾キー
 * @param platform OS の種類（`app_info` の platform）
 * @returns 全選択のキーなら true
 */
export function isSelectAllKey(event: SelectAllKeyEvent, platform: string | null): boolean {
  return (
    isPrimaryModifier(event, platform) &&
    !event.shiftKey &&
    !event.altKey &&
    event.key.toLowerCase() === "a"
  );
}

/**
 * 表示中のテーブルをすべて選んだ選択を返す。同じ DB の選択なら起点を引き継ぐ。
 *
 * @param current 今の選択
 * @param database DB 名
 * @param visibleNames その DB で表示中のテーブル名（表示順）
 * @returns 新しい選択
 */
export function selectAllSchemaSelection(
  current: SchemaSelection,
  database: string,
  visibleNames: readonly string[],
): SchemaSelection {
  return {
    database,
    names: new Set(visibleNames),
    anchor: current.database === database ? current.anchor : null,
  };
}
