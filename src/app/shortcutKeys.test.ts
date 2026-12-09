import { describe, expect, it } from "vitest";
import {
  DEFAULT_SHORTCUTS,
  actionFor,
  customShortcuts,
  formatShortcut,
  resolveShortcuts,
  shortcutFromEvent,
  shortcutProblems,
  type KeyPress,
} from "./shortcutKeys";

/**
 * テスト用のキー操作を作る。
 *
 * @param code `KeyboardEvent.code` の値
 * @param modifiers 押している修飾キー
 * @returns キー操作
 */
function press(code: string, modifiers: Partial<KeyPress> = {}): KeyPress {
  return { code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...modifiers };
}

describe("shortcutKeys", () => {
  it("書いていない操作は既定を使い、null は割り当てなしにする", () => {
    const resolved = resolveShortcuts({ newQuery: "Mod+KeyN", closeWindow: null });
    expect(resolved.newQuery).toBe("Mod+KeyN");
    expect(resolved.closeWindow).toBeNull();
    expect(resolved.closeTab).toBe(DEFAULT_SHORTCUTS.closeTab);
    expect(resolveShortcuts(undefined)).toEqual(DEFAULT_SHORTCUTS);
  });

  it("保存するのは既定と違うキーだけにする", () => {
    expect(customShortcuts(resolveShortcuts({}))).toEqual({});
    expect(
      customShortcuts(
        resolveShortcuts({ newQuery: "Mod+KeyN", closeWindow: null, runAll: "Mod+Shift+Enter" }),
      ),
    ).toEqual({ newQuery: "Mod+KeyN", closeWindow: null });
  });

  it("macOS は ⌘ を Mod、control を Ctrl として書き、修飾キーだけのときは対象外にする", () => {
    expect(shortcutFromEvent(press("KeyK", { metaKey: true }), "macos")).toBe("Mod+KeyK");
    expect(
      shortcutFromEvent(press("Enter", { metaKey: true, shiftKey: true, altKey: true }), "macos"),
    ).toBe("Mod+Alt+Shift+Enter");
    expect(shortcutFromEvent(press("KeyF", { metaKey: true, ctrlKey: true }), "macos")).toBe(
      "Mod+Ctrl+KeyF",
    );
    expect(shortcutFromEvent(press("MetaLeft", { metaKey: true }), "macos")).toBeNull();
  });

  it("macOS 以外は Ctrl を Mod として書き、Windows キー付きは対象外にする", () => {
    expect(shortcutFromEvent(press("KeyK", { ctrlKey: true }), "windows")).toBe("Mod+KeyK");
    expect(shortcutFromEvent(press("KeyK", { metaKey: true }), "windows")).toBeNull();
    expect(shortcutFromEvent(press("F5"), null)).toBe("F5");
  });

  it("キー操作に当てはまる操作を、調べる操作の中から返す", () => {
    const shortcuts = resolveShortcuts({});
    expect(actionFor(press("KeyW", { metaKey: true }), shortcuts, "macos")).toBe("closeTab");
    expect(actionFor(press("KeyW", { ctrlKey: true }), shortcuts, "macos")).toBeNull();
    expect(actionFor(press("KeyW", { ctrlKey: true }), shortcuts, "windows")).toBe("closeTab");
    expect(
      actionFor(press("Enter", { ctrlKey: true }), shortcuts, "windows", ["newQuery", "closeTab"]),
    ).toBeNull();
    expect(actionFor(press("Enter", { ctrlKey: true }), shortcuts, "windows")).toBe("runCurrent");
  });

  it("macOS は記号、それ以外は Ctrl+ の形で表示し、割り当てなしは「なし」にする", () => {
    expect(formatShortcut("Mod+Shift+Enter", "macos")).toBe("⇧⌘Enter");
    expect(formatShortcut("Mod+Ctrl+Alt+KeyK", "macos")).toBe("⌃⌥⌘K");
    expect(formatShortcut("Mod+Shift+KeyW", "windows")).toBe("Ctrl+Shift+W");
    expect(formatShortcut("Alt+Digit1", "windows")).toBe("Alt+1");
    expect(formatShortcut("Mod+Comma", null)).toBe("Ctrl+,");
    expect(formatShortcut(null, "macos")).toBe("なし");
  });

  it("重なり・修飾キーのないキー・OS の操作と同じキーを問題にする", () => {
    const problems = shortcutProblems(
      resolveShortcuts({
        newQuery: "Mod+KeyK",
        runCurrent: "KeyR",
        runAll: "Mod+KeyC",
        closeWindow: "Shift+KeyW",
      }),
      "macos",
    );
    expect(problems.newQuery).toMatch(/データベースを切り替える/);
    expect(problems.switchDatabase).toMatch(/新しいクエリタブを開く/);
    expect(problems.runCurrent).toMatch(/修飾キー/);
    expect(problems.closeWindow).toMatch(/修飾キー/);
    expect(problems.runAll).toMatch(/OS/);
    expect(problems.closeTab).toBeUndefined();
  });

  it("既定のキーと F キー単体には問題がなく、Windows の予約は Windows だけで問題にする", () => {
    expect(shortcutProblems(resolveShortcuts({}), "macos")).toEqual({});
    expect(shortcutProblems(resolveShortcuts({}), "windows")).toEqual({});
    expect(shortcutProblems(resolveShortcuts({ runCurrent: "F5" }), "windows")).toEqual({});
    const redo = resolveShortcuts({ runAll: "Mod+KeyY" });
    expect(shortcutProblems(redo, "windows").runAll).toMatch(/OS/);
    expect(shortcutProblems(redo, "macos").runAll).toBeUndefined();
  });
});
