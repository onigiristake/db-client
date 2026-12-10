import { beforeEach, describe, expect, it } from "vitest";
import type { ConnectionProfile, SessionInfo } from "../lib/ipc";
import {
  toSavedQueryLink,
  useWorkspaces,
  type QueryTab,
  type SavedQueryLink,
  type Workspace,
  type WorkspaceTab,
} from "./workspaces";

const LINK: SavedQueryLink = { id: "saved-1", name: "users", connectionId: "conn" };

/**
 * テスト用のクエリタブを作る。
 *
 * @param id タブ ID
 * @param sql SQL
 * @param savedQuery ひも付ける保存クエリ
 * @returns クエリタブ
 */
function query(id: string, sql: string, savedQuery?: SavedQueryLink): QueryTab {
  return { id, kind: "query", title: `タブ ${id}`, sql, savedQuery };
}

/**
 * テスト用のワークスペースを作る。最初のタブを選んでおく。
 *
 * @param id ワークスペース ID
 * @param tabs タブ
 * @returns ワークスペース
 */
function workspace(id: string, tabs: WorkspaceTab[]): Workspace {
  return {
    id,
    connection: {} as ConnectionProfile,
    session: {} as SessionInfo,
    lost: false,
    dataEditUnlocked: false,
    databases: [],
    currentDatabase: null,
    tabs,
    activeTabId: tabs[0]?.id ?? null,
    sidebar: "saved",
    sidebarCollapsed: false,
    schemaVersion: 0,
    queryCounter: tabs.length,
  };
}

/**
 * ストアからワークスペースを取り出す。
 *
 * @param id ワークスペース ID
 * @returns ワークスペース
 */
function workspaceOf(id: string): Workspace {
  const found = useWorkspaces.getState().workspaces.find((w) => w.id === id);
  if (!found) throw new Error(`ワークスペース ${id} がありません`);
  return found;
}

/**
 * 選択中のタブを取り出す。
 *
 * @param id ワークスペース ID
 * @returns 選択中のタブ
 */
function activeTab(id: string): WorkspaceTab | undefined {
  const w = workspaceOf(id);
  return w.tabs.find((tab) => tab.id === w.activeTabId);
}

beforeEach(() => {
  useWorkspaces.setState({ workspaces: [], activeId: null });
});

describe("toSavedQueryLink", () => {
  it("ID・名前・接続定義の ID だけを取り出す", () => {
    expect(
      toSavedQueryLink({
        id: "saved-1",
        connectionId: null,
        name: "users",
        sql: "SELECT 1",
        updatedAt: 1,
      }),
    ).toEqual({ id: "saved-1", name: "users", connectionId: null });
  });
});

describe("openSql", () => {
  it("保存クエリを新しいタブで開くと、クエリ名の見出しでひも付ける", () => {
    useWorkspaces.setState({ workspaces: [workspace("w", [query("a", "SELECT 0")])] });
    useWorkspaces.getState().openSql("w", "SELECT 1", LINK.name, LINK);
    const tab = activeTab("w");
    expect(workspaceOf("w").tabs).toHaveLength(2);
    expect(tab).toMatchObject({ kind: "query", title: "users", sql: "SELECT 1", savedQuery: LINK });
  });

  it("保存クエリを空のタブに入れると、そのタブをひも付ける", () => {
    useWorkspaces.setState({ workspaces: [workspace("w", [query("a", "")])] });
    useWorkspaces.getState().openSql("w", "SELECT 1", LINK.name, LINK);
    expect(workspaceOf("w").tabs).toHaveLength(1);
    expect(activeTab("w")).toMatchObject({ id: "a", title: "users", savedQuery: LINK });
  });

  it("保存クエリでない SQL を空のひも付きタブに入れると、ひも付けを外す", () => {
    useWorkspaces.setState({ workspaces: [workspace("w", [query("a", " ", LINK)])] });
    useWorkspaces.getState().openSql("w", "SELECT 2");
    expect(activeTab("w")).toMatchObject({ id: "a", sql: "SELECT 2", savedQuery: undefined });
  });
});

describe("linkSavedQuery", () => {
  it("指定したクエリタブだけをひも付け、見出しをクエリ名にする", () => {
    useWorkspaces.setState({
      workspaces: [workspace("w", [query("a", "SELECT 1"), query("b", "SELECT 2")])],
    });
    useWorkspaces.getState().linkSavedQuery("w", "b", LINK);
    const [a, b] = workspaceOf("w").tabs;
    expect(a).toMatchObject({ title: "タブ a", savedQuery: undefined });
    expect(b).toMatchObject({ title: "users", savedQuery: LINK });
  });
});

describe("forgetSavedQuery", () => {
  it("すべてのワークスペースから、その保存クエリへのひも付けだけを外す（見出しはそのまま）", () => {
    const other: SavedQueryLink = { id: "saved-2", name: "orders", connectionId: null };
    const untouched = workspace("y", [query("c", "SELECT 3", other)]);
    useWorkspaces.setState({
      workspaces: [
        workspace("x", [query("a", "SELECT 1", LINK), query("b", "SELECT 2", other)]),
        untouched,
      ],
    });
    useWorkspaces.getState().forgetSavedQuery(LINK.id);
    const [a, b] = workspaceOf("x").tabs;
    expect(a).toMatchObject({ title: "タブ a", savedQuery: undefined });
    expect(b).toMatchObject({ savedQuery: other });
    expect(workspaceOf("y")).toBe(untouched);
  });
});
