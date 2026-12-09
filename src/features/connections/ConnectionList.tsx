import { useCallback, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  DndContext,
  PointerSensor,
  closestCenter,
  pointerWithin,
  useDroppable,
  useSensor,
  useSensors,
  type Active,
  type Announcements,
  type CollisionDetection,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type Over,
} from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ChevronDown, ChevronRight, FolderPlus, Plus, Search, Settings } from "lucide-react";
import { errorMessage, isCancelled, type ConnectionProfile } from "../../lib/ipc";
import { cn } from "../../lib/cn";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/field";
import { ContextMenu } from "../../components/ui/menu";
import { confirmDialog } from "../../components/ui/confirm";
import { toast } from "../../components/ui/toast";
import { emptyProfile, useConnections } from "../../stores/connections";
import { useModalWindow } from "../../stores/modalWindow";
import { useWorkspaces } from "../../stores/workspaces";
import { accentColors } from "../../themes/themes";
import { useSystemDark } from "../../themes/useAppTheme";
import { GroupCreateDialog } from "./GroupCreateDialog";
import { describeTarget } from "./connectionTarget";
import {
  arrangement,
  groupProfiles,
  moveConnection,
  moveGroup,
  type ConnectionGroup,
} from "./connectionGroups";

const COLLAPSED_STORAGE_KEY = "db-client:collapsed-connection-groups";
const UNGROUPED_LABEL = "グループなし";
const UNGROUPED_KEY = "";
const DRAG_ACTIVATION_DISTANCE_PX = 8;
const GROUP_ID_PREFIX = "group:";
const SECTION_ID_PREFIX = "section:";

interface DragItem {
  type: "card" | "group" | "section";
  group: string | null;
}

/**
 * ドラッグしているもの・落とす先の種類とグループを返す。
 *
 * @param item ドラッグしているもの、または落とす先
 * @returns 種類とグループ。わからなければ undefined
 */
function dragItem(item: { data: { current?: unknown } } | null): DragItem | undefined {
  return item?.data.current as DragItem | undefined;
}

/**
 * グループの見出しのドラッグに使う ID を作る。
 *
 * @param group グループ名（グループなしは null）
 * @returns ID
 */
function groupDragId(group: string | null): string {
  return `${GROUP_ID_PREFIX}${group ?? UNGROUPED_KEY}`;
}

/**
 * ドラッグの当たり判定。グループの見出しを動かしているときは、グループ同士だけを見る。
 * 接続を動かしているときは、ポインタの下の接続 → ポインタの下のほかのグループ（見出しと並び）→
 * 同じグループのいちばん近い接続の順に探す（グループの外で離しても、別のグループへは移さない）。
 *
 * @param args 当たり判定に渡される情報
 * @returns 当たった落とす先
 */
const collisionDetection: CollisionDetection = (args) => {
  const moving = dragItem(args.active);
  const containers = (match: (item: DragItem) => boolean) =>
    args.droppableContainers.filter((container) => {
      const item = dragItem(container);
      return item !== undefined && match(item);
    });
  if (moving?.type === "group") {
    return closestCenter({
      ...args,
      droppableContainers: containers((item) => item.type === "group"),
    });
  }
  const underCard = pointerWithin({
    ...args,
    droppableContainers: containers((item) => item.type === "card"),
  });
  if (underCard.length > 0) return underCard;
  const underOtherSection = pointerWithin({
    ...args,
    droppableContainers: containers(
      (item) => item.type === "section" && item.group !== moving?.group,
    ),
  });
  if (underOtherSection.length > 0) return underOtherSection;
  return closestCenter({
    ...args,
    droppableContainers: containers((item) => item.type === "card" && item.group === moving?.group),
  });
};

/**
 * 折りたたんだグループを読む。読めない環境では、何も折りたたんでいないことにする。
 *
 * @returns 折りたたんだグループのキー（グループなしは空文字）
 */
function loadCollapsed(): Set<string> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(COLLAPSED_STORAGE_KEY) ?? "[]");
    return new Set(Array.isArray(saved) ? saved.filter((key) => typeof key === "string") : []);
  } catch {
    return new Set();
  }
}

/**
 * 折りたたんだグループを覚える。書けない環境では何もしない（見た目だけの状態のため）。
 *
 * @param collapsed 折りたたんだグループのキー
 */
function saveCollapsed(collapsed: ReadonlySet<string>): void {
  try {
    localStorage.setItem(COLLAPSED_STORAGE_KEY, JSON.stringify([...collapsed]));
  } catch {
    return;
  }
}

/**
 * 接続 1 件分の行。接続の色の丸と名前を出す。
 * クリックで選び、ダブルクリックか Enter で接続する。右クリックで接続・編集・複製・削除を選べる。
 * 並べ替えられるときは、ドラッグでグループの中の並べ替えや、別のグループへの移動ができる。
 *
 * @param props 接続定義・所属するグループ・並べ替えられるか・OS がダークか・選択中か・接続中か・
 *   選択・接続・編集・複製・削除の処理
 * @returns 行
 */
function ConnectionRow({
  profile,
  group,
  sortable,
  dark,
  selected,
  connecting,
  onSelect,
  onConnect,
  onEdit,
  onDuplicate,
  onRemove,
}: {
  profile: ConnectionProfile;
  group: string | null;
  sortable: boolean;
  dark: boolean;
  selected: boolean;
  connecting: boolean;
  onSelect: () => void;
  onConnect: () => void;
  onEdit: () => void;
  onDuplicate: () => void;
  onRemove: () => void;
}) {
  const { setNodeRef, listeners, transform, transition, isDragging } = useSortable({
    id: profile.id,
    data: { type: "card", group } satisfies DragItem,
    disabled: !sortable,
  });
  const { accent } = accentColors(profile, dark);

  /**
   * Enter で接続する。
   *
   * @param event キーのイベント
   */
  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    onConnect();
  };

  return (
    <ContextMenu
      items={[
        { label: "接続", onSelect: onConnect },
        { label: "編集", onSelect: onEdit },
        { label: "複製", onSelect: onDuplicate },
        { label: "削除", danger: true, onSelect: onRemove },
      ]}
    >
      <button
        ref={setNodeRef}
        type="button"
        data-ui="connection-row"
        data-selected={selected ? "" : undefined}
        style={{ transform: CSS.Translate.toString(transform), transition }}
        className={cn(
          "flex w-full items-center gap-2.5 px-2.5 py-1.5 text-left",
          selected ? "bg-accent-soft" : "hover:bg-row-hover",
          isDragging ? "relative z-10 opacity-80" : "transition-transform",
        )}
        onClick={(event) => {
          event.currentTarget.focus();
          onSelect();
        }}
        onFocus={onSelect}
        onContextMenu={onSelect}
        onDoubleClick={onConnect}
        onKeyDown={handleKeyDown}
        {...listeners}
      >
        <span
          aria-hidden="true"
          data-color-dot
          className="h-2.5 w-2.5 shrink-0 rounded-full"
          style={{ background: accent }}
        />
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{profile.name}</span>
        {connecting && <span className="shrink-0 text-xs text-muted">接続中…</span>}
      </button>
    </ContextMenu>
  );
}

/**
 * グループ 1 つ分のまとまり。見出し（開閉の印・名前・件数）と接続の行を出す。
 * 見出しを押すと開閉し、名前のあるグループは見出しをドラッグしてグループを並べ替えられる。
 * 接続を落とす先としても働き、折りたたみ中でも見出しに落とせばこのグループの末尾へ移る。
 *
 * @param props グループ名・件数・見出しを出すか・折りたたみ中か・並べ替えられるか・接続を落とそうとしているか・
 *   開閉の処理・接続の行
 * @returns グループのまとまり
 */
function ConnectionSection({
  group,
  count,
  showHeader,
  collapsed,
  sortable,
  dropTarget,
  onToggle,
  children,
}: {
  group: string | null;
  count: number;
  showHeader: boolean;
  collapsed: boolean;
  sortable: boolean;
  dropTarget: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const {
    setNodeRef: setSortableRef,
    setActivatorNodeRef,
    listeners,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: groupDragId(group),
    data: { type: "group", group } satisfies DragItem,
    disabled: !sortable || group === null,
  });
  const { setNodeRef: setDroppableRef } = useDroppable({
    id: `${SECTION_ID_PREFIX}${group ?? UNGROUPED_KEY}`,
    data: { type: "section", group } satisfies DragItem,
    disabled: !sortable,
  });
  const setSectionRef = useCallback(
    (node: HTMLElement | null) => {
      setSortableRef(node);
      setDroppableRef(node);
    },
    [setSortableRef, setDroppableRef],
  );
  return (
    <section
      ref={setSectionRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      aria-label={showHeader ? (group ?? UNGROUPED_LABEL) : undefined}
      data-drop-target={dropTarget ? "" : undefined}
      className={cn(
        isDragging && "relative z-10 opacity-80",
        dropTarget && "bg-accent-soft outline-1 outline-accent-text outline-dashed",
      )}
    >
      {showHeader && (
        <button
          ref={setActivatorNodeRef}
          type="button"
          data-ui="group-header"
          aria-expanded={!collapsed}
          className="flex w-full items-center gap-1 px-1.5 pt-2 pb-1 text-xs font-semibold text-muted hover:text-fg"
          onClick={onToggle}
          {...listeners}
        >
          {collapsed ? (
            <ChevronRight size={14} className="shrink-0" />
          ) : (
            <ChevronDown size={14} className="shrink-0" />
          )}
          <span className="min-w-0 truncate">{group ?? UNGROUPED_LABEL}</span>
          <span className="shrink-0 font-normal">{count}</span>
        </button>
      )}
      {!collapsed && children}
    </section>
  );
}

/**
 * 保存済みの接続の一覧。接続していないときの小さいウィンドウと、接続画面から開くパネルの両方で使う。
 * 上の行に新しい接続・新しいグループ・検索（名前と接続先で絞り込む）と、設定を開く処理を渡されたときは右端に設定ボタンを置き、
 * その下に接続を並べる。グループがあれば見出しを付け、見出しを押すと折りたためる（状態は覚えておく。検索中は折りたたまない）。
 * 接続の行をドラッグすると、グループの中で並べ替えたり、別のグループ（見出しにも落とせる）へ移したりできる。
 * グループがあり「グループなし」が空のときは、接続をドラッグしている間だけ空の「グループなし」を出し、グループから外す先にする。
 * 名前のあるグループは、見出しをドラッグしてグループの順を変えられる。検索中と並び順を保存している間はドラッグできない。
 * 行のダブルクリックか Enter で接続し、右クリックで接続・編集・複製・削除を選べる。
 * 新しい接続と編集は、メインの上に重ねる別ウィンドウで開く。
 *
 * @param props 接続を開いたあとの処理（パネルを閉じるなど）・設定を開く処理（なければ設定ボタンを出さない）
 * @returns 接続一覧
 */
export function ConnectionList({
  onConnected,
  onOpenSettings,
}: {
  onConnected?: () => void;
  onOpenSettings?: () => void;
}) {
  const profiles = useConnections((state) => state.profiles);
  const remove = useConnections((state) => state.remove);
  const duplicate = useConnections((state) => state.duplicate);
  const arrange = useConnections((state) => state.arrange);
  const openWorkspace = useWorkspaces((state) => state.open);
  const closeWorkspace = useWorkspaces((state) => state.close);
  const openModal = useModalWindow((state) => state.openModal);
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [connecting, setConnecting] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(loadCollapsed);
  const [reordering, setReordering] = useState(false);
  const [draggingCard, setDraggingCard] = useState(false);
  const [dropTarget, setDropTarget] = useState<{ group: string | null } | null>(null);
  const dark = useSystemDark();
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: DRAG_ACTIVATION_DISTANCE_PX } }),
  );

  const groups = groupProfiles(profiles);
  const hasGroups = groups.some((group) => group.name !== null);

  /**
   * 読み上げに使う名前を返す。接続なら接続名、グループの見出しや並びならグループ名にする。
   *
   * @param item ドラッグしているもの、または落とす先
   * @returns 名前
   */
  const labelOf = (item: Active | Over) => {
    const info = dragItem(item);
    if (info?.type === "card") return profiles.find((p) => p.id === item.id)?.name ?? "";
    return info?.group ?? UNGROUPED_LABEL;
  };

  const announcements: Announcements = {
    onDragStart: ({ active }) => `「${labelOf(active)}」を持ち上げました`,
    onDragOver: ({ active, over }) =>
      over && over.id !== active.id
        ? `「${labelOf(active)}」を「${labelOf(over)}」の位置へ動かしています`
        : undefined,
    onDragEnd: ({ active, over }) =>
      over && over.id !== active.id
        ? `「${labelOf(active)}」を「${labelOf(over)}」の位置に置きました`
        : `「${labelOf(active)}」を元の位置に戻しました`,
    onDragCancel: ({ active }) => `「${labelOf(active)}」の移動をやめました`,
  };

  /**
   * グループを開閉し、その状態を覚える。もうないグループの状態は捨てる。
   *
   * @param group グループ名（グループなしは null）
   */
  const toggleGroup = (group: string | null) => {
    const key = group ?? UNGROUPED_KEY;
    const existing = new Set(groups.map((item) => item.name ?? UNGROUPED_KEY));
    const next = new Set([...collapsed].filter((item) => existing.has(item)));
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setCollapsed(next);
    saveCollapsed(next);
  };

  /**
   * 接続のドラッグを始めたら、グループから外す先（空の「グループなし」）を出せるようにする。
   *
   * @param event ドラッグの始まりのイベント
   */
  const handleDragStart = ({ active }: DragStartEvent) => {
    setDraggingCard(dragItem(active)?.type === "card");
  };

  /**
   * 接続を別のグループの上へ動かしている間、そのグループを落とす先として示す。
   *
   * @param event ドラッグ中のイベント
   */
  const handleDragOver = ({ active, over }: DragOverEvent) => {
    const moving = dragItem(active);
    const target = dragItem(over);
    setDropTarget(
      moving?.type === "card" && target && target.group !== moving.group
        ? { group: target.group }
        : null,
    );
  };

  /**
   * ドラッグが終わったとき（落とした・やめた）に、落とす先の印と空の「グループなし」を消す。
   */
  const clearDragState = () => {
    setDropTarget(null);
    setDraggingCard(false);
  };

  /**
   * ドロップしたあとのグループの一覧を求める。グループの見出しなら並べ替え、接続なら並べ替えか別のグループへの移動にする。
   *
   * @param active ドラッグしたもの
   * @param over 落とした先
   * @returns 新しいグループの一覧。変わらなければ null
   */
  const arrangedAfterDrop = (active: Active, over: Over): ConnectionGroup[] | null => {
    const moving = dragItem(active);
    const target = dragItem(over);
    if (!moving || !target || active.id === over.id) return null;
    if (moving.type === "group") {
      if (moving.group === null || target.type !== "group") return null;
      const named = groups.filter((group) => group.name !== null).map((group) => group.name);
      return moveGroup(groups, moving.group, named.indexOf(target.group));
    }
    const id = String(active.id);
    const members = groups.find((group) => group.name === target.group)?.profiles ?? [];
    if (target.type !== "card") {
      return moveConnection(groups, id, target.group, members.length);
    }
    const overIndex = members.findIndex((profile) => profile.id === over.id);
    return moveConnection(groups, id, target.group, overIndex);
  };

  /**
   * ドロップした位置に合わせて、並び順とグループを変えて保存する。保存が終わるまでは次のドラッグを受け付けない。
   * 保存に失敗したら理由を出す（並びは元に戻る）。
   *
   * @param event ドラッグの終わりのイベント
   */
  const handleDragEnd = async ({ active, over }: DragEndEvent) => {
    clearDragState();
    const next = over ? arrangedAfterDrop(active, over) : null;
    if (!next) return;
    setReordering(true);
    try {
      await arrange(arrangement(next));
    } catch (error) {
      toast.error(`並び順を保存できません\n${errorMessage(error)}`);
    } finally {
      setReordering(false);
    }
  };

  /**
   * 接続定義の作成・編集の画面を、別ウィンドウで開く。開けなければ理由を出す。
   *
   * @param profile 編集する接続定義（新規なら ID が空）
   */
  const openEditor = (profile: ConnectionProfile) => {
    openModal({
      kind: "connectionEditor",
      title: profile.id ? "接続の編集" : "新しい接続",
      payload: profile,
    }).catch((error) => toast.error(`画面を開けません: ${errorMessage(error)}`));
  };

  /**
   * 接続してワークスペースを開き、開けたら知らせる。別の接続を開いている途中なら何もしない（二重に開かないため）。
   *
   * @param profile 接続定義
   */
  const connect = async (profile: ConnectionProfile) => {
    if (connecting !== null) return;
    setConnecting(profile.id);
    try {
      await openWorkspace(profile);
      onConnected?.();
    } catch (error) {
      if (!isCancelled(error))
        toast.error(`「${profile.name}」に接続できません\n${errorMessage(error)}`);
    } finally {
      setConnecting(null);
    }
  };

  /**
   * 接続定義を複製する。失敗したら理由を出す。
   *
   * @param profile 接続定義
   */
  const duplicateConnection = (profile: ConnectionProfile) => {
    void duplicate(profile.id).catch((error) => toast.error(errorMessage(error)));
  };

  /**
   * 確認してから接続定義を削除する。この接続で開いているワークスペースは先に閉じる。
   *
   * @param profile 接続定義
   */
  const confirmRemove = async (profile: ConnectionProfile) => {
    const ok = await confirmDialog({
      title: "接続を削除",
      message: `「${profile.name}」を削除します。保存したパスワード・履歴・この接続の保存クエリも消えます。開いている場合は閉じます。`,
      confirmLabel: "削除",
      danger: true,
    });
    if (!ok) return;
    try {
      const openIds = useWorkspaces
        .getState()
        .workspaces.filter((w) => w.connection.id === profile.id)
        .map((w) => w.id);
      for (const id of openIds) {
        await closeWorkspace(id);
      }
      await remove(profile.id);
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  const needle = search.trim().toLowerCase();
  const matches = (p: ConnectionProfile) =>
    !needle ||
    p.name.toLowerCase().includes(needle) ||
    describeTarget(p).toLowerCase().includes(needle);
  const draggable = !needle && !reordering;
  const shownGroups = groups
    .map((group) => ({ ...group, shown: group.profiles.filter(matches) }))
    .filter(
      (group) => group.shown.length > 0 || (group.name === null && hasGroups && draggingCard),
    );

  return (
    <div data-ui="connection-list" className="flex h-full flex-col overflow-hidden">
      <div data-ui="connection-toolbar" className="flex shrink-0 items-center gap-1 px-3 py-2">
        <Button
          size="icon"
          variant="ghost"
          aria-label="新しい接続"
          title="新しい接続"
          onClick={() => openEditor(emptyProfile())}
        >
          <Plus size={16} />
        </Button>
        <Button
          size="icon"
          variant="ghost"
          aria-label="新しいグループ"
          title="新しいグループ"
          onClick={() => setCreatingGroup(true)}
        >
          <FolderPlus size={16} />
        </Button>
        <div className="relative min-w-0 flex-1">
          <Search
            size={14}
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted"
          />
          <Input
            type="search"
            data-ui="search"
            className="pl-8"
            placeholder="接続を検索…"
            aria-label="接続を検索"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        {onOpenSettings && (
          <Button
            size="icon"
            variant="ghost"
            aria-label="設定"
            title="設定"
            onClick={onOpenSettings}
          >
            <Settings size={16} />
          </Button>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-1.5 pb-2">
        {profiles.length === 0 ? (
          <p className="px-2.5 py-2 text-sm text-muted">
            接続がまだありません。「＋」から MySQL・MariaDB・SQLite の接続を登録してください。
          </p>
        ) : shownGroups.length === 0 ? (
          <p className="px-2.5 py-2 text-sm text-muted">検索に合う接続はありません。</p>
        ) : (
          <DndContext
            sensors={sensors}
            collisionDetection={collisionDetection}
            accessibility={{
              announcements,
              screenReaderInstructions: {
                draggable: "ドラッグして並べ替えたり、別のグループへ移したりできます",
              },
            }}
            onDragStart={handleDragStart}
            onDragOver={handleDragOver}
            onDragCancel={clearDragState}
            onDragEnd={(event) => void handleDragEnd(event)}
          >
            <SortableContext
              items={shownGroups
                .filter((group) => group.name !== null)
                .map((group) => groupDragId(group.name))}
              strategy={verticalListSortingStrategy}
            >
              {shownGroups.map((group) => {
                const key = group.name ?? UNGROUPED_KEY;
                const isCollapsed = !needle && hasGroups && collapsed.has(key);
                return (
                  <ConnectionSection
                    key={key}
                    group={group.name}
                    count={group.shown.length}
                    showHeader={hasGroups}
                    collapsed={isCollapsed}
                    sortable={draggable}
                    dropTarget={dropTarget !== null && dropTarget.group === group.name}
                    onToggle={() => toggleGroup(group.name)}
                  >
                    <SortableContext
                      items={group.shown.map((profile) => profile.id)}
                      strategy={verticalListSortingStrategy}
                    >
                      {group.shown.map((profile) => (
                        <ConnectionRow
                          key={profile.id}
                          profile={profile}
                          group={group.name}
                          sortable={draggable}
                          dark={dark}
                          selected={selectedId === profile.id}
                          connecting={connecting === profile.id}
                          onSelect={() => setSelectedId(profile.id)}
                          onConnect={() => void connect(profile)}
                          onEdit={() => openEditor(profile)}
                          onDuplicate={() => duplicateConnection(profile)}
                          onRemove={() => void confirmRemove(profile)}
                        />
                      ))}
                      {group.shown.length === 0 && (
                        <p className="px-2.5 py-1.5 text-xs text-muted">
                          ここに落とすとグループから外れます
                        </p>
                      )}
                    </SortableContext>
                  </ConnectionSection>
                );
              })}
            </SortableContext>
          </DndContext>
        )}
      </div>
      {creatingGroup && <GroupCreateDialog onClose={() => setCreatingGroup(false)} />}
    </div>
  );
}
