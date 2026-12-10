import { create } from "zustand";
import {
  api,
  errorMessage,
  type ConnectionProfile,
  type SavedQuery,
  type SessionInfo,
} from "../lib/ipc";
import { newId } from "../lib/id";
import { closeAllTabs, closeOtherTabs, closeTabsToRight, moveTab } from "./workspaceTabs";

export interface SavedQueryLink {
  id: string;
  name: string;
  connectionId: string | null;
}

export interface QueryTab {
  id: string;
  kind: "query";
  title: string;
  sql: string;
  editorFocusRequest?: number;
  savedQuery?: SavedQueryLink;
}

export interface TableTab {
  id: string;
  kind: "table" | "structure";
  title: string;
  database: string;
  table: string;
}

export type WorkspaceTab = QueryTab | TableTab;

export type SidebarView = "schema" | "history" | "saved";

export interface Workspace {
  id: string;
  connection: ConnectionProfile;
  session: SessionInfo;
  lost: boolean;
  dataEditUnlocked: boolean;
  databases: string[];
  currentDatabase: string | null;
  tabs: WorkspaceTab[];
  activeTabId: string | null;
  sidebar: SidebarView;
  sidebarCollapsed: boolean;
  schemaVersion: number;
  queryCounter: number;
}

interface WorkspacesState {
  workspaces: Workspace[];
  activeId: string | null;
  open: (profile: ConnectionProfile) => Promise<void>;
  close: (id: string) => Promise<void>;
  reconnect: (id: string) => Promise<boolean>;
  setActive: (id: string | null) => void;
  markLost: (sessionId: string) => void;
  setDataEditUnlocked: (id: string, unlocked: boolean) => Promise<void>;
  update: (id: string, patch: Partial<Workspace>) => void;
  changeDatabase: (id: string, database: string) => Promise<void>;
  addQueryTab: (id: string, sql?: string) => void;
  openTableTab: (id: string, kind: TableTab["kind"], database: string, table: string) => void;
  closeTab: (id: string, tabId: string) => void;
  closeOtherTabs: (id: string, tabId: string) => void;
  closeTabsToRight: (id: string, tabId: string) => void;
  closeAllTabs: (id: string) => void;
  moveTab: (id: string, tabId: string, targetTabId: string) => void;
  setActiveTab: (id: string, tabId: string) => void;
  setQuerySql: (id: string, tabId: string, sql: string) => void;
  openSql: (id: string, sql: string, title?: string, savedQuery?: SavedQueryLink) => void;
  linkSavedQuery: (id: string, tabId: string, link: SavedQueryLink) => void;
  forgetSavedQuery: (savedQueryId: string) => void;
  toggleSidebar: (id: string) => void;
}

/**
 * 保存クエリから、クエリタブにひも付けておく値（ID・名前・接続定義の ID）だけを取り出す。
 *
 * @param query 保存クエリ
 * @returns タブにひも付ける保存クエリ
 */
export function toSavedQueryLink(query: SavedQuery): SavedQueryLink {
  return { id: query.id, name: query.name, connectionId: query.connectionId };
}

/**
 * 新しいクエリタブを作る。
 *
 * @param index 見出しに付ける番号
 * @param sql 最初に入れておく SQL
 * @param title 見出し（省略時は「クエリ 番号」）
 * @param savedQuery ひも付ける保存クエリ（なければひも付けない）
 * @returns クエリタブ
 */
function queryTab(index: number, sql = "", title?: string, savedQuery?: SavedQueryLink): QueryTab {
  return { id: newId(), kind: "query", title: title ?? `クエリ ${index}`, sql, savedQuery };
}

/**
 * 新しいクエリタブを足したワークスペースを返す。タブの番号はワークスペースごとの連番で、閉じたタブの番号は使い回さない。
 *
 * @param workspace ワークスペース
 * @param sql 最初に入れておく SQL
 * @param title 見出し（省略時は「クエリ 番号」）
 * @param savedQuery ひも付ける保存クエリ（なければひも付けない）
 * @returns タブを足したワークスペース
 */
function withNewQueryTab(
  workspace: Workspace,
  sql?: string,
  title?: string,
  savedQuery?: SavedQueryLink,
): Workspace {
  const number = workspace.queryCounter + 1;
  const tab = queryTab(number, sql, title, savedQuery);
  return {
    ...workspace,
    tabs: [...workspace.tabs, tab],
    activeTabId: tab.id,
    queryCounter: number,
  };
}

export const useWorkspaces = create<WorkspacesState>((set, get) => {
  /**
   * 指定したワークスペースだけを書き換える。
   *
   * @param id ワークスペース ID
   * @param change 書き換え内容を返す関数
   */
  const mutate = (id: string, change: (workspace: Workspace) => Workspace) =>
    set({ workspaces: get().workspaces.map((w) => (w.id === id ? change(w) : w)) });

  return {
    workspaces: [],
    activeId: null,
    open: async (profile) => {
      const session = await api.sessionOpen(profile.id);
      const first = queryTab(1);
      const workspace: Workspace = {
        id: newId(),
        connection: profile,
        session,
        lost: false,
        dataEditUnlocked: false,
        databases: [],
        currentDatabase: session.currentDatabase ?? profile.database ?? null,
        tabs: [first],
        activeTabId: first.id,
        sidebar: "schema",
        sidebarCollapsed: false,
        schemaVersion: 0,
        queryCounter: 1,
      };
      set({ workspaces: [...get().workspaces, workspace], activeId: workspace.id });
    },
    close: async (id) => {
      const workspace = get().workspaces.find((w) => w.id === id);
      const remaining = get().workspaces.filter((w) => w.id !== id);
      const activeId = get().activeId === id ? (remaining.at(-1)?.id ?? null) : get().activeId;
      set({ workspaces: remaining, activeId });
      if (workspace) {
        await api.sessionClose(workspace.session.sessionId);
      }
    },
    reconnect: async (id) => {
      const workspace = get().workspaces.find((w) => w.id === id);
      if (!workspace) return false;
      try {
        await api.sessionClose(workspace.session.sessionId);
      } catch (error) {
        console.warn("切れたセッションを閉じられません", errorMessage(error));
      }
      const session = await api.sessionOpen(workspace.connection.id);
      if (!get().workspaces.some((w) => w.id === id)) {
        await api.sessionClose(session.sessionId);
        return false;
      }
      mutate(id, (w) => ({
        ...w,
        session,
        lost: false,
        dataEditUnlocked: false,
        currentDatabase: session.currentDatabase ?? w.currentDatabase,
        schemaVersion: w.schemaVersion + 1,
      }));
      return true;
    },
    setActive: (id) => set({ activeId: id }),
    markLost: (sessionId) =>
      set({
        workspaces: get().workspaces.map((w) =>
          w.session.sessionId === sessionId ? { ...w, lost: true } : w,
        ),
      }),
    /**
     * テーブルデータの編集の禁止を、このワークスペースのセッションの間だけ解除する・戻す。
     * Rust に伝えてから状態を変える。待っている間に再接続でセッションが変わっていたら、状態は変えない（新しいセッションは禁止のまま）。
     *
     * @param id ワークスペース ID
     * @param unlocked 解除するか
     */
    setDataEditUnlocked: async (id, unlocked) => {
      const workspace = get().workspaces.find((w) => w.id === id);
      if (!workspace) return;
      const sessionId = workspace.session.sessionId;
      await api.sessionSetDataEditUnlocked(sessionId, unlocked);
      mutate(id, (w) =>
        w.session.sessionId === sessionId ? { ...w, dataEditUnlocked: unlocked } : w,
      );
    },
    update: (id, patch) => mutate(id, (w) => ({ ...w, ...patch })),
    changeDatabase: async (id, database) => {
      const workspace = get().workspaces.find((w) => w.id === id);
      if (!workspace) return;
      const current = await api.schemaUseDatabase(workspace.session.sessionId, database);
      mutate(id, (w) => ({ ...w, currentDatabase: current ?? database }));
    },
    addQueryTab: (id, sql) => mutate(id, (w) => withNewQueryTab(w, sql)),
    openTableTab: (id, kind, database, table) =>
      mutate(id, (w) => {
        const existing = w.tabs.find(
          (tab) => tab.kind === kind && tab.database === database && tab.table === table,
        );
        if (existing) return { ...w, activeTabId: existing.id };
        const tab: TableTab = {
          id: newId(),
          kind,
          database,
          table,
          title: kind === "table" ? table : `${table}（構造）`,
        };
        return { ...w, tabs: [...w.tabs, tab], activeTabId: tab.id };
      }),
    closeTab: (id, tabId) =>
      mutate(id, (w) => {
        const index = w.tabs.findIndex((tab) => tab.id === tabId);
        const tabs = w.tabs.filter((tab) => tab.id !== tabId);
        const activeTabId =
          w.activeTabId === tabId
            ? (tabs[Math.min(index, tabs.length - 1)]?.id ?? null)
            : w.activeTabId;
        return { ...w, tabs, activeTabId };
      }),
    closeOtherTabs: (id, tabId) => mutate(id, (w) => closeOtherTabs(w, tabId)),
    closeTabsToRight: (id, tabId) => mutate(id, (w) => closeTabsToRight(w, tabId)),
    closeAllTabs: (id) => mutate(id, (w) => closeAllTabs(w)),
    moveTab: (id, tabId, targetTabId) => mutate(id, (w) => moveTab(w, tabId, targetTabId)),
    setActiveTab: (id, tabId) => mutate(id, (w) => ({ ...w, activeTabId: tabId })),
    setQuerySql: (id, tabId, sql) =>
      mutate(id, (w) => ({
        ...w,
        tabs: w.tabs.map((tab) =>
          tab.id === tabId && tab.kind === "query" ? { ...tab, sql } : tab,
        ),
      })),
    /**
     * SQL をクエリタブで開く。表示中のタブが空のクエリタブならそこに入れ、エディタにカーソルを置くよう頼む
     * （`editorFocusRequest` を増やす）。そうでなければ新しいクエリタブを足す（新しいタブはエディタを作ったときにカーソルを置く）。
     * 開いたタブは `savedQuery` にひも付ける。空のタブに入れるときも、前のひも付けは `savedQuery` で置き換える
     * （省略時は外す。別の SQL で元の保存クエリを上書きしないため）。
     *
     * @param id ワークスペース ID
     * @param sql 開く SQL
     * @param title 見出し（省略時は今の見出しか「クエリ 番号」）
     * @param savedQuery ひも付ける保存クエリ（保存クエリを開くとき）
     */
    openSql: (id, sql, title, savedQuery) =>
      mutate(id, (w) => {
        const active = w.tabs.find((tab) => tab.id === w.activeTabId);
        if (active?.kind === "query" && active.sql.trim() === "") {
          const filled = {
            ...active,
            sql,
            title: title ?? active.title,
            savedQuery,
            editorFocusRequest: (active.editorFocusRequest ?? 0) + 1,
          };
          return { ...w, tabs: w.tabs.map((tab) => (tab.id === active.id ? filled : tab)) };
        }
        return withNewQueryTab(w, sql, title, savedQuery);
      }),
    /**
     * クエリタブを保存クエリにひも付け、見出しをクエリ名にする。以後そのタブの保存は、この保存クエリへの上書きになる。
     *
     * @param id ワークスペース ID
     * @param tabId クエリタブの ID
     * @param link ひも付ける保存クエリ
     */
    linkSavedQuery: (id, tabId, link) =>
      mutate(id, (w) => ({
        ...w,
        tabs: w.tabs.map((tab) =>
          tab.id === tabId && tab.kind === "query"
            ? { ...tab, title: link.name, savedQuery: link }
            : tab,
        ),
      })),
    /**
     * 削除した保存クエリへのひも付けを、すべてのワークスペースのタブから外す（見出しはそのまま）。
     * 全接続共通の保存クエリは、ほかの接続のタブにもひも付いていることがあるため。
     *
     * @param savedQueryId 削除した保存クエリの ID
     */
    forgetSavedQuery: (savedQueryId) => {
      /**
       * 削除した保存クエリにひも付いたクエリタブかを返す。
       *
       * @param tab タブ
       * @returns ひも付いていれば true
       */
      const isLinked = (tab: WorkspaceTab): tab is QueryTab =>
        tab.kind === "query" && tab.savedQuery?.id === savedQueryId;
      set({
        workspaces: get().workspaces.map((w) =>
          w.tabs.some(isLinked)
            ? {
                ...w,
                tabs: w.tabs.map((tab) =>
                  isLinked(tab) ? { ...tab, savedQuery: undefined } : tab,
                ),
              }
            : w,
        ),
      });
    },
    toggleSidebar: (id) => mutate(id, (w) => ({ ...w, sidebarCollapsed: !w.sidebarCollapsed })),
  };
});
