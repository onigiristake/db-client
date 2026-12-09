import { MACOS_PLATFORM } from "../stores/appearance";

export type ShortcutAction =
  | "newQuery"
  | "closeTab"
  | "runCurrent"
  | "runAll"
  | "formatSql"
  | "switchDatabase"
  | "toggleSidebar"
  | "createSelect"
  | "closeWindow";

export type ShortcutSettings = Partial<Record<string, string | null>>;

export type ResolvedShortcuts = Record<ShortcutAction, string | null>;

export interface KeyPress {
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

export const SHORTCUT_ACTIONS: readonly { id: ShortcutAction; label: string }[] = [
  { id: "newQuery", label: "新しいクエリタブを開く" },
  { id: "closeTab", label: "タブを閉じる（タブがなければ接続を閉じる）" },
  { id: "runCurrent", label: "カーソル位置の文を実行" },
  { id: "runAll", label: "全文を実行" },
  { id: "formatSql", label: "SQL を整形" },
  { id: "switchDatabase", label: "データベースを切り替える" },
  { id: "toggleSidebar", label: "サイドバーを開閉" },
  { id: "createSelect", label: "選んでいるテーブルの SELECT 文を作る" },
  { id: "closeWindow", label: "ウィンドウを閉じる" },
];

export const DEFAULT_SHORTCUTS: Readonly<Record<ShortcutAction, string>> = {
  newQuery: "Mod+KeyT",
  closeTab: "Mod+KeyW",
  runCurrent: "Mod+Enter",
  runAll: "Mod+Shift+Enter",
  formatSql: "Alt+Shift+KeyF",
  switchDatabase: "Mod+KeyK",
  toggleSidebar: "Mod+KeyB",
  createSelect: "Mod+Shift+KeyS",
  closeWindow: "Mod+Shift+KeyW",
};

const MOD = "Mod";
const CTRL = "Ctrl";
const ALT = "Alt";
const SHIFT = "Shift";
const SEPARATOR = "+";
const UNASSIGNED_LABEL = "なし";

const MODIFIER_CODES = new Set([
  "MetaLeft",
  "MetaRight",
  "OSLeft",
  "OSRight",
  "ControlLeft",
  "ControlRight",
  "AltLeft",
  "AltRight",
  "ShiftLeft",
  "ShiftRight",
  "CapsLock",
  "Fn",
  "FnLock",
]);
const FUNCTION_KEY = /^F([1-9]|1[0-9]|2[0-4])$/;
const LETTER_KEY = /^Key([A-Z])$/;
const DIGIT_KEY = /^Digit([0-9])$/;

const KEY_LABELS: Readonly<Record<string, string>> = {
  Comma: ",",
  Period: ".",
  Slash: "/",
  Semicolon: ";",
  Quote: "'",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Minus: "-",
  Equal: "=",
  Backquote: "`",
  IntlYen: "¥",
  IntlRo: "_",
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
};

const RESERVED: Readonly<Record<"mac" | "other", readonly string[]>> = {
  mac: [
    "Mod+KeyC",
    "Mod+KeyV",
    "Mod+KeyX",
    "Mod+KeyA",
    "Mod+KeyZ",
    "Mod+Shift+KeyZ",
    "Mod+KeyQ",
    "Mod+KeyH",
    "Mod+Alt+KeyH",
    "Mod+KeyM",
    "Mod+Ctrl+KeyF",
  ],
  other: ["Mod+KeyC", "Mod+KeyV", "Mod+KeyX", "Mod+KeyA", "Mod+KeyZ", "Mod+KeyY", "Alt+F4"],
};

/**
 * 設定のショートカットに既定を補い、操作ごとのキーを決める。設定に書いていない操作は既定を使い、`null` は割り当てなしにする。
 *
 * @param settings 設定のショートカット（操作名 → キー）
 * @returns 操作ごとのキー
 */
export function resolveShortcuts(settings: ShortcutSettings | undefined): ResolvedShortcuts {
  const resolved = { ...DEFAULT_SHORTCUTS } as ResolvedShortcuts;
  for (const { id } of SHORTCUT_ACTIONS) {
    if (settings && id in settings) resolved[id] = settings[id] ?? null;
  }
  return resolved;
}

/**
 * 操作ごとのキーのうち、既定と違うものだけを返す。設定にはこれだけを保存し、既定が変わったときに追従できるようにする。
 *
 * @param shortcuts 操作ごとのキー
 * @returns 既定と違う操作とそのキー（割り当てなしは null）
 */
export function customShortcuts(shortcuts: ResolvedShortcuts): Record<string, string | null> {
  const custom: Record<string, string | null> = {};
  for (const { id } of SHORTCUT_ACTIONS) {
    if (shortcuts[id] !== DEFAULT_SHORTCUTS[id]) custom[id] = shortcuts[id];
  }
  return custom;
}

/**
 * キー操作を、ショートカットの書き方（例 `Mod+Shift+KeyK`）にする。修飾キーだけを押したときと、
 * macOS 以外で Windows キーを押しているときは対象外にする。
 *
 * @param event 押されたキーと修飾キー
 * @param platform OS の種類（`app_info` の platform）
 * @returns ショートカットの文字列。対象外なら null
 */
export function shortcutFromEvent(event: KeyPress, platform: string | null): string | null {
  if (!event.code || MODIFIER_CODES.has(event.code)) return null;
  const mac = platform === MACOS_PLATFORM;
  if (!mac && event.metaKey) return null;
  const parts: string[] = [];
  if (mac ? event.metaKey : event.ctrlKey) parts.push(MOD);
  if (mac && event.ctrlKey) parts.push(CTRL);
  if (event.altKey) parts.push(ALT);
  if (event.shiftKey) parts.push(SHIFT);
  parts.push(event.code);
  return parts.join(SEPARATOR);
}

/**
 * キー操作に当てはまる操作を返す。
 *
 * @param event 押されたキーと修飾キー
 * @param shortcuts 操作ごとのキー
 * @param platform OS の種類
 * @param actions 調べる操作（省略時はすべて）
 * @returns 当てはまる操作。なければ null
 */
export function actionFor(
  event: KeyPress,
  shortcuts: ResolvedShortcuts,
  platform: string | null,
  actions: readonly ShortcutAction[] = SHORTCUT_ACTIONS.map(({ id }) => id),
): ShortcutAction | null {
  const pressed = shortcutFromEvent(event, platform);
  if (pressed === null) return null;
  return actions.find((action) => shortcuts[action] === pressed) ?? null;
}

/**
 * キーの名前を、画面に出す文字にする。
 *
 * @param code `KeyboardEvent.code` の値
 * @returns 表示用の文字
 */
function keyLabel(code: string): string {
  return LETTER_KEY.exec(code)?.[1] ?? DIGIT_KEY.exec(code)?.[1] ?? KEY_LABELS[code] ?? code;
}

/**
 * ショートカットを、画面に出す文字にする。macOS は記号（例 ⇧⌘K）、それ以外は `Ctrl+Shift+K` の形にする。
 *
 * @param shortcut ショートカットの文字列（割り当てなしは null）
 * @param platform OS の種類
 * @returns 表示用の文字
 */
export function formatShortcut(shortcut: string | null, platform: string | null): string {
  if (!shortcut) return UNASSIGNED_LABEL;
  const parts = shortcut.split(SEPARATOR);
  const key = keyLabel(parts.at(-1) ?? "");
  const modifiers = new Set(parts.slice(0, -1));
  if (platform === MACOS_PLATFORM) {
    const symbols = [
      modifiers.has(CTRL) ? "⌃" : "",
      modifiers.has(ALT) ? "⌥" : "",
      modifiers.has(SHIFT) ? "⇧" : "",
      modifiers.has(MOD) ? "⌘" : "",
    ].join("");
    return `${symbols}${key}`;
  }
  const names = [
    modifiers.has(MOD) ? "Ctrl" : "",
    modifiers.has(ALT) ? "Alt" : "",
    modifiers.has(SHIFT) ? "Shift" : "",
  ].filter(Boolean);
  return [...names, key].join(SEPARATOR);
}

/**
 * 操作ごとのキーの問題を洗い出す。同じキーの重なり・修飾キーのないキー（F キーは除く）・
 * OS や編集の操作（コピーなど）と同じキーを問題にする。
 *
 * @param shortcuts 操作ごとのキー
 * @param platform OS の種類
 * @returns 問題のある操作と、その理由
 */
export function shortcutProblems(
  shortcuts: ResolvedShortcuts,
  platform: string | null,
): Partial<Record<ShortcutAction, string>> {
  const reserved = RESERVED[platform === MACOS_PLATFORM ? "mac" : "other"];
  const problems: Partial<Record<ShortcutAction, string>> = {};
  for (const { id } of SHORTCUT_ACTIONS) {
    const shortcut = shortcuts[id];
    if (!shortcut) continue;
    const parts = shortcut.split(SEPARATOR);
    const key = parts.at(-1) ?? "";
    const hasModifier = parts.slice(0, -1).some((part) => part !== SHIFT);
    if (!hasModifier && !FUNCTION_KEY.test(key)) {
      problems[id] = "⌘・Ctrl・Alt などの修飾キーと組み合わせてください";
      continue;
    }
    if (reserved.includes(shortcut)) {
      problems[id] = "OS や編集の操作（コピーなど）と同じキーです";
      continue;
    }
    const other = SHORTCUT_ACTIONS.find(
      (action) => action.id !== id && shortcuts[action.id] === shortcut,
    );
    if (other) problems[id] = `「${other.label}」と同じキーです`;
  }
  return problems;
}
