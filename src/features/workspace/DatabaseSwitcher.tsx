import { useEffect, useId, useState, type KeyboardEvent } from "react";
import { Database } from "lucide-react";
import { api, errorMessage } from "../../lib/ipc";
import { cn } from "../../lib/cn";
import { Dialog } from "../../components/ui/dialog";
import { Input } from "../../components/ui/field";
import { toast } from "../../components/ui/toast";
import { useDatabaseSwitcher } from "../../stores/databaseSwitcher";
import { useWorkspaces, type Workspace } from "../../stores/workspaces";

/**
 * DB を切り替える一覧のダイアログ。どのワークスペースで開くかはストア（`useDatabaseSwitcher`）で決める。
 *
 * @returns ダイアログ（開いていなければ何も出さない）
 */
export function DatabaseSwitcher() {
  const workspaceId = useDatabaseSwitcher((state) => state.workspaceId);
  const close = useDatabaseSwitcher((state) => state.close);
  const workspace = useWorkspaces(
    (state) => state.workspaces.find((w) => w.id === workspaceId) ?? null,
  );
  if (!workspace) return null;
  return <DatabaseSwitcherDialog key={workspace.id} workspace={workspace} onClose={close} />;
}

/**
 * DB の一覧を文字で絞り込み、↑↓・Enter かクリックで選んで切り替えるダイアログ。開くたびに DB の一覧を読み直す。
 * 切り替えると、スキーマツリーとエディタの今の DB がいっしょに変わる。
 *
 * @param props ワークスペース・閉じるときの処理
 * @returns ダイアログ
 */
function DatabaseSwitcherDialog({
  workspace,
  onClose,
}: {
  workspace: Workspace;
  onClose: () => void;
}) {
  const changeDatabase = useWorkspaces((state) => state.changeDatabase);
  const listId = useId();
  const [databases, setDatabases] = useState<string[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [highlight, setHighlight] = useState(0);
  const [switching, setSwitching] = useState(false);
  const sessionId = workspace.session.sessionId;
  const currentDatabase = workspace.currentDatabase;

  useEffect(() => {
    let cancelled = false;
    api
      .schemaDatabases(sessionId)
      .then((list) => {
        if (cancelled) return;
        setDatabases(list);
        setHighlight(Math.max(currentDatabase ? list.indexOf(currentDatabase) : 0, 0));
      })
      .catch((error) => !cancelled && setLoadError(errorMessage(error)));
    return () => {
      cancelled = true;
    };
  }, [sessionId, currentDatabase]);

  const needle = filter.trim().toLowerCase();
  const visible = (databases ?? []).filter(
    (name) => !needle || name.toLowerCase().includes(needle),
  );
  const active = Math.min(highlight, Math.max(visible.length - 1, 0));
  const optionId = (index: number) => `${listId}-${index}`;

  useEffect(() => {
    document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [listId, active]);

  /**
   * DB を切り替えて閉じる。切り替えられなければ、理由を出してダイアログは開いたままにする。
   *
   * @param database 切り替え先の DB 名
   */
  const choose = async (database: string) => {
    if (switching) return;
    setSwitching(true);
    try {
      await changeDatabase(workspace.id, database);
      onClose();
    } catch (error) {
      toast.error(`DB を切り替えられません: ${errorMessage(error)}`);
      setSwitching(false);
    }
  };

  /**
   * 絞り込みの入力欄で、↑↓ で選ぶ DB を動かし、Enter で切り替える。
   *
   * @param event キー操作
   */
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setHighlight(Math.min(active + 1, Math.max(visible.length - 1, 0)));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setHighlight(Math.max(active - 1, 0));
    } else if (event.key === "Enter") {
      event.preventDefault();
      const target = visible[active];
      if (target) void choose(target);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="データベースを切り替える"
      description={`${workspace.connection.name} の DB を選びます。エディタの今の DB もいっしょに切り替わります`}
      className="w-[420px]"
    >
      <Input
        autoFocus
        role="combobox"
        aria-expanded
        aria-controls={listId}
        aria-activedescendant={visible.length > 0 ? optionId(active) : undefined}
        aria-label="DB 名で絞り込む"
        placeholder="DB 名で絞り込む"
        value={filter}
        disabled={switching}
        onChange={(event) => {
          setFilter(event.target.value);
          setHighlight(0);
        }}
        onKeyDown={onKeyDown}
      />
      <div
        id={listId}
        role="listbox"
        aria-label="データベース"
        className="mt-2 max-h-72 overflow-auto border border-border bg-panel p-1"
      >
        {loadError !== null && <p className="p-2 text-xs text-danger">{loadError}</p>}
        {databases === null && loadError === null && (
          <p className="p-2 text-xs text-muted">読み込み中…</p>
        )}
        {databases !== null && visible.length === 0 && (
          <p className="p-2 text-xs text-muted">見つかりません</p>
        )}
        {visible.map((name, index) => (
          <div
            key={name}
            id={optionId(index)}
            role="option"
            aria-selected={index === active}
            className={cn(
              "flex cursor-default items-center gap-2 px-2.5 py-1 text-sm",
              index === active ? "bg-accent-soft" : "hover:bg-row-hover",
            )}
            onMouseMove={() => index !== active && setHighlight(index)}
            onClick={() => void choose(name)}
          >
            <Database size={13} className="shrink-0 text-muted" />
            <span className="truncate">{name}</span>
            {name === currentDatabase && (
              <span className="ml-auto shrink-0 text-xs text-muted">今の DB</span>
            )}
          </div>
        ))}
      </div>
    </Dialog>
  );
}
