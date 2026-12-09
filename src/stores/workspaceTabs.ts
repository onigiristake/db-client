interface TabList {
  tabs: { id: string }[];
  activeTabId: string | null;
}

/**
 * 指定したタブより右のタブを閉じる。選択中のタブが閉じたものに含まれていれば、指定したタブを選ぶ。
 *
 * @param workspace タブの並びと選択中のタブ
 * @param tabId 基準のタブ ID（見つからなければ何もしない）
 * @returns 閉じた後のタブの並びと選択中のタブ
 */
export function closeTabsToRight<T extends TabList>(workspace: T, tabId: string): T {
  const index = workspace.tabs.findIndex((tab) => tab.id === tabId);
  if (index < 0) return workspace;
  const tabs = workspace.tabs.slice(0, index + 1);
  const activeTabId = tabs.some((tab) => tab.id === workspace.activeTabId)
    ? workspace.activeTabId
    : tabId;
  return { ...workspace, tabs, activeTabId };
}

/**
 * 指定したタブ以外を閉じ、指定したタブを選ぶ。
 *
 * @param workspace タブの並びと選択中のタブ
 * @param tabId 残すタブ ID（見つからなければ何もしない）
 * @returns 閉じた後のタブの並びと選択中のタブ
 */
export function closeOtherTabs<T extends TabList>(workspace: T, tabId: string): T {
  const tabs = workspace.tabs.filter((tab) => tab.id === tabId);
  if (tabs.length === 0) return workspace;
  return { ...workspace, tabs, activeTabId: tabId };
}

/**
 * タブを別のタブの位置へ動かす。間にあるタブは 1 つずつずれる。選択中のタブは変えない。
 *
 * @param workspace タブの並びと選択中のタブ
 * @param tabId 動かすタブ ID
 * @param targetTabId 動かす先にあるタブ ID（どちらかが見つからないか同じなら何もしない）
 * @returns 並べ替えた後のタブの並びと選択中のタブ
 */
export function moveTab<T extends TabList>(workspace: T, tabId: string, targetTabId: string): T {
  const moving = workspace.tabs.find((tab) => tab.id === tabId);
  const to = workspace.tabs.findIndex((tab) => tab.id === targetTabId);
  if (!moving || to < 0 || tabId === targetTabId) return workspace;
  const tabs = workspace.tabs.filter((tab) => tab.id !== tabId);
  tabs.splice(to, 0, moving);
  return { ...workspace, tabs };
}

/**
 * すべてのタブを閉じる。
 *
 * @param workspace タブの並びと選択中のタブ
 * @returns タブのない状態
 */
export function closeAllTabs<T extends TabList>(workspace: T): T {
  return { ...workspace, tabs: [], activeTabId: null };
}
