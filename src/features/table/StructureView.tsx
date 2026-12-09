import { memo, useEffect, useState } from "react";
import { Copy } from "lucide-react";
import { api, errorMessage, type TableDetail } from "../../lib/ipc";
import { Button } from "../../components/ui/button";
import { toast } from "../../components/ui/toast";
import { copyText } from "../../lib/clipboard";

interface Loaded {
  key: string;
  detail: TableDetail | null;
  ddl: string;
  error: string | null;
}

/**
 * テーブルの列・インデックス・CREATE 文を表示する。取得結果は条件ごとに持ち、再接続などで条件が変われば読み直す。
 *
 * @param props セッション ID・DB 名・テーブル名
 * @returns 構造の画面
 */
export const StructureView = memo(function StructureView({
  sessionId,
  database,
  table,
}: {
  sessionId: string;
  database: string;
  table: string;
}) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const requestKey = JSON.stringify([sessionId, database, table]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      api.schemaTableDetail(sessionId, database, table),
      api.schemaDdl(sessionId, database, table),
    ])
      .then(([detail, ddl]) => {
        if (!cancelled) setLoaded({ key: requestKey, detail, ddl, error: null });
      })
      .catch((err) => {
        if (!cancelled) {
          setLoaded({ key: requestKey, detail: null, ddl: "", error: errorMessage(err) });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, database, table, requestKey]);

  const current = loaded?.key === requestKey ? loaded : null;
  if (current?.error) {
    return <div className="selectable p-4 text-sm text-danger">{current.error}</div>;
  }
  if (!current?.detail) return <div className="p-4 text-sm text-muted">読み込み中…</div>;
  const { detail, ddl } = current;

  return (
    <div className="selectable h-full overflow-auto p-4">
      <h3 className="mb-2 text-sm font-semibold">列</h3>
      <table className="mb-6 w-full border-collapse text-xs">
        <thead>
          <tr className="bg-panel text-left">
            {["名前", "型", "NULL", "既定値", "キー", "補足", "コメント"].map((head) => (
              <th key={head} className="border border-border px-2 py-1 font-semibold">
                {head}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {detail.columns.map((column) => (
            <tr key={column.name}>
              <td className="border border-border px-2 py-1 font-mono">{column.name}</td>
              <td className="border border-border px-2 py-1 font-mono">{column.dataType}</td>
              <td className="border border-border px-2 py-1">{column.nullable ? "可" : "不可"}</td>
              <td className="border border-border px-2 py-1 font-mono">
                {column.defaultValue ?? ""}
              </td>
              <td className="border border-border px-2 py-1">
                {column.primaryKey ? "主キー" : ""}
              </td>
              <td className="border border-border px-2 py-1">
                {[column.autoIncrement && "自動採番", column.generated && "生成列"]
                  .filter(Boolean)
                  .join("・")}
              </td>
              <td className="border border-border px-2 py-1">{column.comment ?? ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <h3 className="mb-2 text-sm font-semibold">インデックス</h3>
      {detail.indexes.length === 0 ? (
        <p className="mb-6 text-xs text-muted">ありません</p>
      ) : (
        <table className="mb-6 w-full border-collapse text-xs">
          <thead>
            <tr className="bg-panel text-left">
              {["名前", "種類", "列"].map((head) => (
                <th key={head} className="border border-border px-2 py-1 font-semibold">
                  {head}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {detail.indexes.map((index) => (
              <tr key={index.name}>
                <td className="border border-border px-2 py-1 font-mono">{index.name}</td>
                <td className="border border-border px-2 py-1">
                  {index.primary ? "主キー" : index.unique ? "ユニーク" : "通常"}
                </td>
                <td className="border border-border px-2 py-1 font-mono">
                  {index.columns.join(", ")}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-sm font-semibold">CREATE 文</h3>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => void copyText(ddl).then((ok) => ok && toast.success("コピーしました"))}
        >
          <Copy size={14} />
          コピー
        </Button>
      </div>
      <pre className="overflow-auto border border-border bg-panel p-3 font-mono text-xs whitespace-pre-wrap">
        {ddl}
      </pre>
    </div>
  );
});
