import { useEffect, useState } from "react";
import { RefreshCw, Trash2 } from "lucide-react";
import { api, errorMessage, type HistoryEntry, type SavedQuery } from "../../lib/ipc";
import { cn } from "../../lib/cn";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/field";
import { confirmDialog } from "../../components/ui/confirm";
import { toast } from "../../components/ui/toast";
import { useWorkspaces } from "../../stores/workspaces";

const HISTORY_LIMIT = 300;

/**
 * UNIX 時刻（ミリ秒）を表示用の日時にする。
 *
 * @param ms ミリ秒
 * @returns 「MM/DD HH:mm」形式の文字列
 */
function formatTime(ms: number): string {
  return new Date(ms).toLocaleString("ja-JP", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * 実行履歴の一覧。押すとエディタに開く。
 *
 * @param props 接続定義の ID と SQL を開く処理
 * @returns 履歴パネル
 */
export function HistoryPanel({
  connectionId,
  onOpen,
}: {
  connectionId: string;
  onOpen: (sql: string) => void;
}) {
  const [entries, setEntries] = useState<HistoryEntry[]>([]);
  const [search, setSearch] = useState("");
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    api
      .historyList(connectionId, search.trim() || null, HISTORY_LIMIT)
      .then((list) => !cancelled && setEntries(list))
      .catch((error) => !cancelled && toast.error(errorMessage(error)));
    return () => {
      cancelled = true;
    };
  }, [connectionId, search, reloadKey]);

  /**
   * この接続の履歴を消す。
   */
  const clear = async () => {
    const ok = await confirmDialog({
      title: "履歴を消去",
      message: "この接続の実行履歴をすべて消します。元に戻せません。",
      confirmLabel: "消去",
      danger: true,
    });
    if (!ok) return;
    try {
      await api.historyClear(connectionId);
      setEntries([]);
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center gap-1 px-2.5 pt-1 pb-2">
        <Input
          data-ui="search"
          className="h-7 text-xs"
          placeholder="SQL を検索"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <Button
          size="icon"
          variant="ghost"
          title="再読み込み"
          onClick={() => setReloadKey((key) => key + 1)}
        >
          <RefreshCw size={14} />
        </Button>
        <Button size="icon" variant="ghost" title="履歴を消去" onClick={() => void clear()}>
          <Trash2 size={14} />
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-1.5 pb-2">
        {entries.length === 0 && <div className="p-3 text-xs text-muted">履歴はありません</div>}
        {entries.map((entry) => (
          <button
            key={entry.id}
            type="button"
            data-ui="list-row"
            className="block w-full px-2 py-1.5 text-left hover:bg-row-hover"
            onClick={() => onOpen(entry.sql)}
            title="エディタに開く"
          >
            <div className="flex items-center gap-2 text-[10px] text-muted">
              <span>{formatTime(entry.executedAt)}</span>
              <span>{entry.elapsedMs} ms</span>
              {!entry.success && <span className="text-danger">エラー</span>}
            </div>
            <div
              className={cn(
                "line-clamp-3 font-mono text-xs break-all whitespace-pre-wrap",
                !entry.success && "text-danger",
              )}
            >
              {entry.sql}
            </div>
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * 保存クエリの一覧。押すとエディタに開く。削除したら、その保存クエリにひも付いたタブのひも付けを外す。
 *
 * @param props 接続定義の ID・保存クエリを開く処理・再読み込みのきっかけ
 * @returns 保存クエリパネル
 */
export function SavedQueriesPanel({
  connectionId,
  onOpen,
  refreshKey,
}: {
  connectionId: string;
  onOpen: (query: SavedQuery) => void;
  refreshKey: number;
}) {
  const [queries, setQueries] = useState<SavedQuery[]>([]);
  const [reloadKey, setReloadKey] = useState(0);
  const forgetSavedQuery = useWorkspaces((state) => state.forgetSavedQuery);

  useEffect(() => {
    let cancelled = false;
    api
      .savedQueryList(connectionId)
      .then((list) => !cancelled && setQueries(list))
      .catch((error) => !cancelled && toast.error(errorMessage(error)));
    return () => {
      cancelled = true;
    };
  }, [connectionId, refreshKey, reloadKey]);

  /**
   * 保存クエリを消す。
   *
   * @param query 消すクエリ
   */
  const remove = async (query: SavedQuery) => {
    const ok = await confirmDialog({
      title: "保存クエリを削除",
      message: `「${query.name}」を削除します。`,
      confirmLabel: "削除",
      danger: true,
    });
    if (!ok) return;
    try {
      await api.savedQueryDelete(query.id);
      forgetSavedQuery(query.id);
      setReloadKey((key) => key + 1);
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  return (
    <div className="h-full overflow-auto px-1.5 pb-2">
      {queries.length === 0 && (
        <div className="p-3 text-xs text-muted">
          保存クエリはありません。エディタの「保存」で追加できます。
        </div>
      )}
      {queries.map((query) => (
        <div
          key={query.id}
          data-ui="list-row"
          className="group flex items-start gap-1 px-2 py-1.5 hover:bg-row-hover"
        >
          <button
            type="button"
            className="min-w-0 flex-1 text-left"
            onClick={() => onOpen(query)}
            title="エディタに開く"
          >
            <div className="flex items-center gap-1 text-xs font-semibold">
              <span className="truncate">{query.name}</span>
              {query.connectionId === null && (
                <span className="shrink-0 text-[10px] font-normal text-muted">（全接続）</span>
              )}
            </div>
            <div className="line-clamp-2 font-mono text-[11px] break-all text-muted">
              {query.sql}
            </div>
          </button>
          <Button
            size="icon"
            variant="ghost"
            className="opacity-0 group-hover:opacity-100"
            title="削除"
            onClick={() => void remove(query)}
          >
            <Trash2 size={13} />
          </Button>
        </div>
      ))}
    </div>
  );
}
