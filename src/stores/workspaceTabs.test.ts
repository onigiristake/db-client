import { describe, expect, it } from "vitest";
import { closeAllTabs, closeOtherTabs, closeTabsToRight, moveTab } from "./workspaceTabs";

/**
 * テスト用のタブの並びを作る。
 *
 * @param activeTabId 選択中のタブ ID
 * @returns a・b・c・d の 4 つのタブ
 */
function workspace(activeTabId: string | null) {
  return { name: "w", tabs: ["a", "b", "c", "d"].map((id) => ({ id })), activeTabId };
}

describe("closeTabsToRight", () => {
  it("右側のタブを閉じ、選択中のタブが残っていればそのままにする", () => {
    const result = closeTabsToRight(workspace("a"), "b");
    expect(result.tabs.map((tab) => tab.id)).toEqual(["a", "b"]);
    expect(result.activeTabId).toBe("a");
    expect(result.name).toBe("w");
  });

  it("選択中のタブを閉じたら、基準のタブを選ぶ", () => {
    expect(closeTabsToRight(workspace("d"), "b").activeTabId).toBe("b");
  });

  it("いちばん右や見つからないタブでは何も閉じない", () => {
    expect(closeTabsToRight(workspace("a"), "d").tabs).toHaveLength(4);
    const missing = workspace("a");
    expect(closeTabsToRight(missing, "zz")).toBe(missing);
  });
});

describe("closeOtherTabs", () => {
  it("指定したタブだけを残して選ぶ", () => {
    const result = closeOtherTabs(workspace("a"), "c");
    expect(result.tabs.map((tab) => tab.id)).toEqual(["c"]);
    expect(result.activeTabId).toBe("c");
    expect(result.name).toBe("w");
  });

  it("見つからないタブでは何も閉じない", () => {
    const missing = workspace("a");
    expect(closeOtherTabs(missing, "zz")).toBe(missing);
  });
});

describe("moveTab", () => {
  it("左のタブを右のタブの位置へ動かす", () => {
    const result = moveTab(workspace("a"), "a", "c");
    expect(result.tabs.map((tab) => tab.id)).toEqual(["b", "c", "a", "d"]);
    expect(result.name).toBe("w");
  });

  it("右のタブを左のタブの位置へ動かす", () => {
    expect(moveTab(workspace("a"), "d", "b").tabs.map((tab) => tab.id)).toEqual([
      "a",
      "d",
      "b",
      "c",
    ]);
  });

  it("選択中のタブは変えない", () => {
    expect(moveTab(workspace("b"), "a", "d").activeTabId).toBe("b");
  });

  it("見つからないタブや同じタブでは何も動かさない", () => {
    const original = workspace("a");
    expect(moveTab(original, "zz", "b")).toBe(original);
    expect(moveTab(original, "a", "zz")).toBe(original);
    expect(moveTab(original, "b", "b")).toBe(original);
  });
});

describe("closeAllTabs", () => {
  it("すべてのタブを閉じ、選択を外す", () => {
    expect(closeAllTabs(workspace("c"))).toEqual({ name: "w", tabs: [], activeTabId: null });
  });
});
