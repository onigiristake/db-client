import { memo, useCallback, useEffect, useState } from "react";
import { Group, Panel, Separator, usePanelRef } from "react-resizable-panels";
import {
  DndContext,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type Announcements,
  type DragEndEvent,
  type UniqueIdentifier,
} from "@dnd-kit/core";
import { SortableContext, horizontalListSortingStrategy, useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  Columns3,
  FileCode2,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Table2,
  Unplug,
  X,
} from "lucide-react";
import { api, errorMessage } from "../../lib/ipc";
import { cn } from "../../lib/cn";
import { onTabKeyDown } from "../../lib/tabKeyDown";
import { Button } from "../../components/ui/button";
import { ContextMenu, DropdownMenu, type MenuItem } from "../../components/ui/menu";
import { toast } from "../../components/ui/toast";
import { useConnections } from "../../stores/connections";
import { useAppearance } from "../../stores/appearance";
import { useSettings } from "../../stores/settings";
import { accessOf, dataEditDenial, withDataEditUnlocked } from "../profiles/accessProfiles";
import { formatShortcut, resolveShortcuts } from "../../app/shortcutKeys";
import {
  toSavedQueryLink,
  useWorkspaces,
  type SidebarView,
  type Workspace,
  type WorkspaceTab,
} from "../../stores/workspaces";
import { QueryTab } from "../editor/QueryTab";
import { TableDataView } from "../table/TableDataView";
import { StructureView } from "../table/StructureView";
import { ExportDialog, type ExportTarget } from "../export/ExportDialog";
import { HistoryPanel, SavedQueriesPanel } from "../history/HistoryPanel";
import { SchemaTree } from "./SchemaTree";
import { openDatabaseSwitcher } from "./databaseSwitch";

const SIDEBAR_VIEWS: { id: SidebarView; label: string }[] = [
  { id: "schema", label: "スキーマ" },
  { id: "history", label: "履歴" },
  { id: "saved", label: "保存済み" },
];

const DRAG_ACTIVATION_DISTANCE_PX = 8;
const MIDDLE_BUTTON = 1;
const SIDEBAR_DEFAULT_SIZE_PX = 260;
const SIDEBAR_MIN_SIZE_PX = 240;
const SIDEBAR_COLLAPSED_SIZE = 0;

/**
 * タブの種類に合わせたアイコンを返す。
 *
 * @param tab タブ
 * @returns アイコン
 */
function tabIcon(tab: WorkspaceTab) {
  if (tab.kind === "query") return <FileCode2 size={13} />;
  if (tab.kind === "table") return <Table2 size={13} />;
  return <Columns3 size={13} />;
}

/**
 * 作業画面の上に並ぶタブ 1 つ。ドラッグで並べ替えられ、右クリックでタブを閉じるメニューを出す。
 * 押すと選び、× か中クリックで閉じる。ドラッグは少し動かしてから始まるので、押す操作とは区別される。
 *
 * @param props タブ・選択中かどうか・右クリックメニューの項目・選ぶときの処理・閉じるときの処理
 * @returns タブ
 */
function SortableTab({
  tab,
  selected,
  menuItems,
  onSelect,
  onClose,
}: {
  tab: WorkspaceTab;
  selected: boolean;
  menuItems: MenuItem[];
  onSelect: () => void;
  onClose: () => void;
}) {
  const { setNodeRef, listeners, transform, transition, isDragging } = useSortable({
    id: tab.id,
  });
  return (
    <ContextMenu items={menuItems}>
      <div
        ref={setNodeRef}
        role="tab"
        tabIndex={0}
        aria-selected={selected}
        style={{
          transform: CSS.Translate.toString(transform && { ...transform, y: 0 }),
          transition,
        }}
        onKeyDown={(event) => onTabKeyDown(event, onSelect)}
        className={cn(
          "group flex h-8 max-w-[220px] shrink-0 cursor-default items-center gap-1.5 pr-1 pl-3 text-xs",
          selected ? "font-semibold text-fg" : "text-muted hover:bg-row-hover hover:text-fg",
          isDragging ? "relative z-10 opacity-80" : "transition-transform",
        )}
        onClick={onSelect}
        onAuxClick={(event) => event.button === MIDDLE_BUTTON && onClose()}
        title={tab.kind === "query" ? tab.title : `${tab.database}.${tab.table}`}
        {...listeners}
      >
        <span className={cn(selected && "text-accent-text")}>{tabIcon(tab)}</span>
        <span className="truncate">{tab.title}</span>
        <button
          type="button"
          data-ui="tab-close"
          className="p-0.5 opacity-60 hover:bg-row-hover hover:opacity-100"
          aria-label="タブを閉じる"
          onClick={(event) => {
            event.stopPropagation();
            onClose();
          }}
        >
          <X size={12} />
        </button>
      </div>
    </ContextMenu>
  );
}

/**
 * 1 つの接続の作業画面。左に接続の色を帯びたガラスのパネル（スキーマ・履歴）、右にクエリやテーブルのタブを並べる。
 * パネルの上の「…」から、DB の切り替えと DB 単位のエクスポートができる。
 * パネル（サイドバー）は、タブの並びの左のボタン（開閉で同じ場所）・キーマップ・境目のドラッグで開閉する。
 * パネルの幅は px で持ち、ウィンドウの大きさが変わっても同じ幅のままにする（右の画面が伸び縮みする）。
 * タブはドラッグで並べ替えられる。
 * 他のワークスペースが変わっても描き直さないよう memo にする。
 *
 * @param props ワークスペースと表示中かどうか
 * @returns ワークスペースの画面
 */
export const WorkspaceView = memo(function WorkspaceView({
  workspace,
  visible,
}: {
  workspace: Workspace;
  visible: boolean;
}) {
  const update = useWorkspaces((state) => state.update);
  const addQueryTab = useWorkspaces((state) => state.addQueryTab);
  const closeTab = useWorkspaces((state) => state.closeTab);
  const closeOtherTabs = useWorkspaces((state) => state.closeOtherTabs);
  const closeTabsToRight = useWorkspaces((state) => state.closeTabsToRight);
  const closeAllTabs = useWorkspaces((state) => state.closeAllTabs);
  const moveTab = useWorkspaces((state) => state.moveTab);
  const savedConnection = useConnections((state) =>
    state.profiles.find((profile) => profile.id === workspace.connection.id),
  );
  const savedName = savedConnection?.name;
  const accessProfiles = useSettings((state) => state.settings.profiles);
  const editDenial = dataEditDenial(
    withDataEditUnlocked(
      accessOf(savedConnection ?? workspace.connection, accessProfiles),
      workspace.dataEditUnlocked,
    ),
  );
  const setActiveTab = useWorkspaces((state) => state.setActiveTab);
  const openSql = useWorkspaces((state) => state.openSql);
  const reconnect = useWorkspaces((state) => state.reconnect);
  const toggleSidebar = useWorkspaces((state) => state.toggleSidebar);
  const sidebarRef = usePanelRef();
  const [completion, setCompletion] = useState<Record<string, string[]>>({});
  const [exportTarget, setExportTarget] = useState<ExportTarget | null>(null);
  const [savedVersion, setSavedVersion] = useState(0);
  const [reconnecting, setReconnecting] = useState(false);
  const platform = useAppearance((state) => state.platform);
  const switchKey = useSettings(
    (state) => resolveShortcuts(state.settings.shortcuts).switchDatabase,
  );
  const sessionId = workspace.session.sessionId;
  const currentDatabase = workspace.currentDatabase;
  const completionDb = workspace.session.dialect === "sqlite" ? "main" : workspace.currentDatabase;
  const onSavedQueriesChange = useCallback(() => setSavedVersion((v) => v + 1), []);
  const sidebarCollapsed = workspace.sidebarCollapsed;
  const sidebarToggleLabel = sidebarCollapsed ? "サイドバーを開く" : "サイドバーを畳む";
  const tabSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: DRAG_ACTIVATION_DISTANCE_PX } }),
  );

  useEffect(() => {
    const panel = sidebarRef.current;
    if (!visible || !panel || panel.isCollapsed() === sidebarCollapsed) return;
    if (sidebarCollapsed) panel.collapse();
    else panel.expand();
  }, [sidebarRef, sidebarCollapsed, visible]);

  /**
   * 境目のドラッグでサイドバーを畳んだ・開いたときに、ワークスペースの状態を合わせる。
   * 隠れている間（幅が 0 になる）の大きさの変化は、操作ではないので無視する。
   */
  const onSidebarResize = () => {
    if (!visible) return;
    const collapsed = sidebarRef.current?.isCollapsed();
    if (collapsed !== undefined && collapsed !== workspace.sidebarCollapsed) {
      update(workspace.id, { sidebarCollapsed: collapsed });
    }
  };

  useEffect(() => {
    let cancelled = false;
    if (!completionDb) return;
    api
      .schemaCompletion(sessionId, completionDb)
      .then((schema) => !cancelled && setCompletion(schema))
      .catch((error) => {
        console.warn("SQL 補完用のスキーマを取得できません", errorMessage(error));
        if (!cancelled) setCompletion({});
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, completionDb, workspace.schemaVersion]);

  /**
   * 読み上げに使うタブの見出しを返す。
   *
   * @param id タブ ID
   * @returns 見出し（見つからなければ空文字）
   */
  const tabTitleOf = (id: UniqueIdentifier) =>
    workspace.tabs.find((tab) => tab.id === id)?.title ?? "";

  const tabAnnouncements: Announcements = {
    onDragStart: ({ active }) => `「${tabTitleOf(active.id)}」を持ち上げました`,
    onDragOver: ({ active, over }) =>
      over && over.id !== active.id
        ? `「${tabTitleOf(active.id)}」を「${tabTitleOf(over.id)}」の位置へ動かしています`
        : undefined,
    onDragEnd: ({ active, over }) =>
      over && over.id !== active.id
        ? `「${tabTitleOf(active.id)}」を「${tabTitleOf(over.id)}」の位置に置きました`
        : `「${tabTitleOf(active.id)}」を元の位置に戻しました`,
    onDragCancel: ({ active }) => `「${tabTitleOf(active.id)}」の移動をやめました`,
  };

  /**
   * ドロップした位置へタブを動かす。
   *
   * @param event ドラッグの終わりのイベント
   */
  const onTabDragEnd = ({ active, over }: DragEndEvent) => {
    if (over) moveTab(workspace.id, String(active.id), String(over.id));
  };

  /**
   * 切れた接続をつなぎ直す。
   */
  const onReconnect = async () => {
    setReconnecting(true);
    try {
      if (await reconnect(workspace.id)) toast.success("再接続しました");
    } catch (error) {
      toast.error(`再接続できませんでした: ${errorMessage(error)}`);
    } finally {
      setReconnecting(false);
    }
  };

  return (
    <div data-workspace className={cn("h-full flex-col", visible ? "flex" : "hidden")}>
      {workspace.lost && (
        <div
          role="alert"
          data-ui="connection-lost"
          className="ornament flex shrink-0 items-center gap-3 px-4 py-2 text-sm text-danger"
        >
          <Unplug size={16} />
          <span>接続が切れました。結果やエディタの内容は残っています。</span>
          <Button
            size="sm"
            variant="danger"
            disabled={reconnecting}
            onClick={() => void onReconnect()}
          >
            {reconnecting ? "再接続中…" : "再接続"}
          </Button>
        </div>
      )}
      <Group orientation="horizontal" className="min-h-0 flex-1">
        <Panel
          data-ui="sidebar"
          panelRef={sidebarRef}
          defaultSize={SIDEBAR_DEFAULT_SIZE_PX}
          minSize={SIDEBAR_MIN_SIZE_PX}
          maxSize="50%"
          collapsible
          collapsedSize={SIDEBAR_COLLAPSED_SIZE}
          groupResizeBehavior="preserve-pixel-size"
          onResize={onSidebarResize}
          className={cn("glass-tint flex flex-col", sidebarCollapsed && "invisible")}
        >
          <div data-ui="sidebar-header" className="flex shrink-0 items-center gap-1 p-2.5 pb-1.5">
            <div
              role="group"
              aria-label="サイドバーの表示"
              data-tabstrip
              className="flex min-w-0 flex-1 p-0.5"
            >
              {SIDEBAR_VIEWS.map((view) => (
                <button
                  key={view.id}
                  type="button"
                  aria-pressed={workspace.sidebar === view.id}
                  className={cn(
                    "h-7 flex-1 text-xs whitespace-nowrap",
                    workspace.sidebar === view.id ? "font-semibold" : "text-muted hover:text-fg",
                  )}
                  onClick={() => update(workspace.id, { sidebar: view.id })}
                >
                  {view.label}
                </button>
              ))}
            </div>
            <DropdownMenu
              trigger={
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label="データベースの操作"
                  title="データベースの操作"
                >
                  <MoreHorizontal size={16} />
                </Button>
              }
              items={[
                {
                  label: switchKey
                    ? `データベースを切り替える…（${formatShortcut(switchKey, platform)}）`
                    : "データベースを切り替える…",
                  disabled: workspace.session.dialect !== "mysql",
                  onSelect: () => openDatabaseSwitcher(workspace),
                },
                {
                  label: "データベースをエクスポート…",
                  disabled: currentDatabase === null,
                  onSelect: () =>
                    currentDatabase !== null &&
                    setExportTarget({ kind: "database", sessionId, database: currentDatabase }),
                },
              ]}
            />
          </div>
          <div className="min-h-0 flex-1">
            {workspace.sidebar === "schema" && (
              <SchemaTree workspace={workspace} onExport={setExportTarget} />
            )}
            {workspace.sidebar === "history" && (
              <HistoryPanel
                connectionId={workspace.connection.id}
                onOpen={(sql) => openSql(workspace.id, sql)}
              />
            )}
            {workspace.sidebar === "saved" && (
              <SavedQueriesPanel
                connectionId={workspace.connection.id}
                onOpen={(query) =>
                  openSql(workspace.id, query.sql, query.name, toSavedQueryLink(query))
                }
                refreshKey={savedVersion}
              />
            )}
          </div>
        </Panel>
        <Separator className="w-px outline-none" />
        <Panel minSize="30%" className="flex flex-col">
          <div
            role="tablist"
            data-tabstrip
            className="flex shrink-0 items-center gap-1 overflow-x-auto"
          >
            <Button
              size="icon"
              variant="ghost"
              data-ui="sidebar-toggle"
              aria-label={sidebarToggleLabel}
              title={sidebarToggleLabel}
              onClick={() => toggleSidebar(workspace.id)}
            >
              {sidebarCollapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
            </Button>
            <DndContext
              sensors={tabSensors}
              collisionDetection={closestCenter}
              accessibility={{
                announcements: tabAnnouncements,
                screenReaderInstructions: { draggable: "ドラッグしてタブを並べ替えられます" },
              }}
              onDragEnd={onTabDragEnd}
            >
              <SortableContext
                items={workspace.tabs.map((tab) => tab.id)}
                strategy={horizontalListSortingStrategy}
              >
                {workspace.tabs.map((tab, index) => (
                  <SortableTab
                    key={tab.id}
                    tab={tab}
                    selected={workspace.activeTabId === tab.id}
                    menuItems={[
                      {
                        label: "他のタブを閉じる",
                        disabled: workspace.tabs.length === 1,
                        onSelect: () => closeOtherTabs(workspace.id, tab.id),
                      },
                      {
                        label: "右側を閉じる",
                        disabled: index === workspace.tabs.length - 1,
                        onSelect: () => closeTabsToRight(workspace.id, tab.id),
                      },
                      { label: "全て閉じる", onSelect: () => closeAllTabs(workspace.id) },
                    ]}
                    onSelect={() => setActiveTab(workspace.id, tab.id)}
                    onClose={() => closeTab(workspace.id, tab.id)}
                  />
                ))}
              </SortableContext>
            </DndContext>
            <Button
              size="icon"
              variant="ghost"
              title="新しいクエリ"
              onClick={() => addQueryTab(workspace.id)}
            >
              <Plus size={14} />
            </Button>
          </div>
          <div className="relative min-h-0 flex-1">
            {workspace.tabs.length === 0 && (
              <div data-ui="empty" className="surface flex h-full items-center justify-center">
                <Button variant="primary" onClick={() => addQueryTab(workspace.id)}>
                  <Plus size={14} />
                  新しいクエリ
                </Button>
              </div>
            )}
            {workspace.tabs.map((tab) => (
              <div
                key={tab.id}
                className={cn(
                  "absolute inset-0",
                  workspace.activeTabId === tab.id ? "block" : "hidden",
                )}
              >
                {tab.kind === "query" && (
                  <QueryTab
                    workspaceId={workspace.id}
                    sessionId={sessionId}
                    dialect={workspace.session.dialect}
                    driver={workspace.connection.driver}
                    connectionId={workspace.connection.id}
                    tab={tab}
                    schema={completion}
                    completionDatabase={completionDb}
                    onExport={setExportTarget}
                    onSavedQueriesChange={onSavedQueriesChange}
                    editDenial={editDenial}
                  />
                )}
                {tab.kind === "table" && (
                  <div data-ui="table-view" className="surface h-full overflow-hidden">
                    <TableDataView
                      sessionId={sessionId}
                      connectionId={workspace.connection.id}
                      database={tab.database}
                      table={tab.table}
                      onExport={setExportTarget}
                      editDenial={editDenial}
                    />
                  </div>
                )}
                {tab.kind === "structure" && (
                  <div data-ui="structure-view" className="surface h-full overflow-hidden">
                    <StructureView
                      sessionId={sessionId}
                      database={tab.database}
                      table={tab.table}
                    />
                  </div>
                )}
              </div>
            ))}
          </div>
        </Panel>
      </Group>
      <ExportDialog
        target={exportTarget}
        connectionName={savedName ?? workspace.connection.name}
        connection={workspace.connection}
        onClose={() => setExportTarget(null)}
      />
    </div>
  );
});
