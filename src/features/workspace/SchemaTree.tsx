import { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Columns3,
  Eye,
  KeyRound,
  RefreshCw,
  Table2,
} from "lucide-react";
import { api, errorMessage, type ColumnInfo, type TableInfo } from "../../lib/ipc";
import { cn } from "../../lib/cn";
import { Input } from "../../components/ui/field";
import { Button } from "../../components/ui/button";
import { ContextMenu } from "../../components/ui/menu";
import { toast } from "../../components/ui/toast";
import { useWorkspaces, type Workspace } from "../../stores/workspaces";
import { MACOS_PLATFORM, useAppearance } from "../../stores/appearance";
import type { ExportTarget } from "../export/ExportDialog";
import { openDatabaseSwitcher } from "./databaseSwitch";
import { CREATE_SELECT_EVENT } from "./createSelect";
import { selectSql } from "./selectSql";
import {
  EMPTY_SCHEMA_SELECTION,
  isSelectAllKey,
  nextSchemaSelection,
  selectAllSchemaSelection,
  selectionModeOf,
  type SchemaSelection,
  type SelectionModifiers,
} from "./schemaSelection";

/**
 * 読み込みに失敗したことと、もう一度試すボタンを表示する。
 *
 * @param props 字下げのクラス・エラーの内容・再試行の処理
 * @returns エラーの行
 */
function LoadError({
  indent,
  message,
  onRetry,
}: {
  indent: string;
  message: string;
  onRetry: () => void;
}) {
  return (
    <div className={cn("flex items-center gap-2 py-0.5 pr-2 text-xs text-danger", indent)}>
      <span className="truncate" title={message}>
        読み込めません
      </span>
      <button type="button" className="shrink-0 underline" onClick={onRetry}>
        再試行
      </button>
    </div>
  );
}

/**
 * テーブル 1 つ分の行。名前のクリックで選び、「＞」で展開すると列を読み込んで表示する。
 * 2 つ以上選んだうちの 1 つを右クリックしたときは、選んだテーブルをまとめてエクスポートできる。
 *
 * @param props ワークスペース・DB 名・テーブル・選んでいるか・選んでいる数・クリックの処理・
 *   エクスポートの開始処理・選んだテーブルのエクスポートの開始処理
 * @returns テーブルの行
 */
function TableNode({
  workspace,
  database,
  table,
  selected,
  selectedCount,
  onSelect,
  onExport,
  onExportSelection,
}: {
  workspace: Workspace;
  database: string;
  table: TableInfo;
  selected: boolean;
  selectedCount: number;
  onSelect: (event: SelectionModifiers) => void;
  onExport: (target: ExportTarget) => void;
  onExportSelection: () => void;
}) {
  const openTableTab = useWorkspaces((state) => state.openTableTab);
  const openSql = useWorkspaces((state) => state.openSql);
  const platform = useAppearance((state) => state.platform);
  const [open, setOpen] = useState(false);
  const [columns, setColumns] = useState<ColumnInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pendingSelectSqlRef = useRef(false);
  const sessionId = workspace.session.sessionId;
  const exportsSelection = selected && selectedCount > 1;

  /**
   * メニューが閉じてフォーカスが戻るときに、メニューで選んだ「SELECT 文を作る」を行う。
   * メニューで選んだときに入れると、閉じたメニューがフォーカスを元の場所へ戻し、SQL を入れたエディタから
   * カーソルが外れてしまうため、戻すのをやめてから入れる。
   *
   * @param event フォーカスを戻すイベント
   */
  const onMenuCloseAutoFocus = (event: Event) => {
    if (!pendingSelectSqlRef.current) return;
    pendingSelectSqlRef.current = false;
    event.preventDefault();
    openSql(workspace.id, selectSql(database, [table.name], workspace.session.dialect));
  };

  useEffect(() => {
    if (!open || columns !== null || error !== null) return;
    let cancelled = false;
    api
      .schemaTableDetail(sessionId, database, table.name)
      .then((detail) => !cancelled && setColumns(detail.columns))
      .catch((err) => !cancelled && setError(errorMessage(err)));
    return () => {
      cancelled = true;
    };
  }, [open, columns, error, sessionId, database, table.name]);

  return (
    <div>
      <ContextMenu
        items={[
          {
            label: "データを開く",
            onSelect: () => openTableTab(workspace.id, "table", database, table.name),
          },
          {
            label: "構造を開く",
            onSelect: () => openTableTab(workspace.id, "structure", database, table.name),
          },
          {
            label: "SELECT 文を作る",
            onSelect: () => {
              pendingSelectSqlRef.current = true;
            },
          },
          exportsSelection
            ? {
                label: `選択した ${selectedCount.toLocaleString()} 個をエクスポート…`,
                onSelect: onExportSelection,
              }
            : {
                label: "エクスポート…",
                onSelect: () =>
                  onExport({
                    kind: "table",
                    sessionId,
                    database,
                    table: table.name,
                    isView: table.kind === "view",
                  }),
              },
        ]}
        onCloseAutoFocus={onMenuCloseAutoFocus}
      >
        <div
          data-ui="tree-row"
          data-selected={selected ? "" : undefined}
          className={cn(
            "flex w-full items-center gap-1 py-0.5 pr-2 pl-1",
            selected ? "bg-accent-soft" : "hover:bg-row-hover",
          )}
        >
          <button
            type="button"
            className="shrink-0"
            aria-expanded={open}
            aria-label={open ? "列を隠す" : "列を表示する"}
            onClick={() => setOpen((current) => !current)}
          >
            {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </button>
          <button
            type="button"
            aria-pressed={selected}
            className="flex min-w-0 flex-1 items-center gap-1 text-left"
            onClick={onSelect}
            onDoubleClick={() => openTableTab(workspace.id, "table", database, table.name)}
            title={`クリックで選択（${platform === MACOS_PLATFORM ? "⌘" : "Ctrl"}・Shift を押しながらで複数選択）・ダブルクリックでデータを開く・右クリックでメニュー`}
          >
            {table.kind === "view" ? (
              <Eye size={14} className="shrink-0 text-muted" />
            ) : (
              <Table2 size={14} className="shrink-0 text-muted" />
            )}
            <span className="truncate">{table.name}</span>
          </button>
        </div>
      </ContextMenu>
      {open && error !== null && (
        <LoadError indent="pl-8" message={error} onRetry={() => setError(null)} />
      )}
      {open && columns === null && error === null && (
        <div className="py-0.5 pl-8 text-xs text-muted">読み込み中…</div>
      )}
      {open &&
        columns?.map((column) => (
          <div
            key={column.name}
            data-ui="tree-column"
            className="flex items-center gap-1 py-0.5 pr-2 pl-8 text-xs"
            title={`${column.name} ${column.dataType}${column.nullable ? "" : " NOT NULL"}`}
          >
            {column.primaryKey ? (
              <KeyRound size={12} className="shrink-0 text-warning" />
            ) : (
              <Columns3 size={12} className="shrink-0 text-muted" />
            )}
            <span className="truncate">{column.name}</span>
            <span className="ml-auto shrink-0 truncate text-[10px] text-muted">
              {column.dataType}
            </span>
          </div>
        ))}
    </div>
  );
}

/**
 * 今の DB のテーブル・ビューの一覧。最初に表示したときに読み込む（DB やスキーマが変わったら、作り直して読み直す）。
 * 一覧の中にフォーカスがあり、テーブルを選んでいるときに ⌘A（Windows は Ctrl+A）を押すと、表示中のテーブルをすべて選ぶ。
 * macOS ではボタンをクリックしてもボタンにフォーカスが移らないため、一覧自体をフォーカスできるようにしてキーを受け取る。
 *
 * @param props ワークスペース・DB 名・絞り込み文字列・選んでいるテーブル名・テーブルのクリックの処理・
 *   全選択の処理・エクスポートの開始処理・選んだテーブルのエクスポートの開始処理
 * @returns テーブル・ビューの行の並び
 */
function TableList({
  workspace,
  database,
  filter,
  selectedNames,
  onSelectTable,
  onSelectAll,
  onExport,
  onExportSelection,
}: {
  workspace: Workspace;
  database: string;
  filter: string;
  selectedNames: ReadonlySet<string>;
  onSelectTable: (name: string, visibleNames: string[], event: SelectionModifiers) => void;
  onSelectAll: (visibleNames: string[]) => void;
  onExport: (target: ExportTarget) => void;
  onExportSelection: () => void;
}) {
  const platform = useAppearance((state) => state.platform);
  const [tables, setTables] = useState<TableInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const sessionId = workspace.session.sessionId;

  useEffect(() => {
    if (tables !== null || error !== null) return;
    let cancelled = false;
    api
      .schemaTables(sessionId, database)
      .then((list) => !cancelled && setTables(list))
      .catch((err) => !cancelled && setError(errorMessage(err)));
    return () => {
      cancelled = true;
    };
  }, [tables, error, sessionId, database]);

  const visible = (tables ?? []).filter((t) => !filter || t.name.toLowerCase().includes(filter));
  const visibleNames = visible.map((t) => t.name);

  return (
    <div
      tabIndex={-1}
      onKeyDown={(event) => {
        if (selectedNames.size === 0 || !isSelectAllKey(event, platform)) return;
        event.preventDefault();
        onSelectAll(visibleNames);
      }}
    >
      {error !== null && <LoadError indent="pl-2" message={error} onRetry={() => setError(null)} />}
      {tables === null && error === null && (
        <div className="py-0.5 pl-2 text-xs text-muted">読み込み中…</div>
      )}
      {tables !== null && visible.length === 0 && (
        <div className="py-0.5 pl-2 text-xs text-muted">
          {filter ? "見つかりません" : "テーブルがありません"}
        </div>
      )}
      {visible.map((table) => (
        <TableNode
          key={table.name}
          workspace={workspace}
          database={database}
          table={table}
          selected={selectedNames.has(table.name)}
          selectedCount={selectedNames.size}
          onSelect={(event) => onSelectTable(table.name, visibleNames, event)}
          onExport={onExport}
          onExportSelection={onExportSelection}
        />
      ))}
    </div>
  );
}

/**
 * 今の DB のテーブル・ビュー → 列の順に展開できるスキーマツリー。必要になったときに読み込む。
 * DB の行は出さず、DB はショートカット（既定 ⌘K）かサイドバーの「…」で切り替える。DB が選ばれていなければ、選ぶよう案内する。
 * テーブルは複数選べ（⌘ / Ctrl で追加・解除、Shift で範囲、選んでいるときの ⌘A / Ctrl+A で表示中のものすべて）、
 * 選んだものをまとめてエクスポートできる。
 * 「SELECT 文を作る」のショートカット（既定 ⇧⌘S）を受け取ると、選んでいるテーブルの SELECT 文を選んだ順に並べて新しいクエリタブに入れる。
 *
 * @param props ワークスペースとエクスポートの開始処理
 * @returns スキーマツリー
 */
export function SchemaTree({
  workspace,
  onExport,
}: {
  workspace: Workspace;
  onExport: (target: ExportTarget) => void;
}) {
  const update = useWorkspaces((state) => state.update);
  const openSql = useWorkspaces((state) => state.openSql);
  const platform = useAppearance((state) => state.platform);
  const sessionId = workspace.session.sessionId;
  const database = workspace.currentDatabase;
  const dialect = workspace.session.dialect;
  const [filter, setFilter] = useState("");
  const [selectionState, setSelectionState] = useState<{
    schemaVersion: number;
    selection: SchemaSelection;
  }>({ schemaVersion: workspace.schemaVersion, selection: EMPTY_SCHEMA_SELECTION });
  const selection =
    selectionState.schemaVersion === workspace.schemaVersion
      ? selectionState.selection
      : EMPTY_SCHEMA_SELECTION;

  useEffect(() => {
    /**
     * 「SELECT 文を作る」の頼みを受け取り、この接続で今の DB のテーブルを選んでいれば、その SELECT 文を新しいクエリタブに入れる。
     * 処理したことは、イベントを取り消して頼んだ側に知らせる。
     *
     * @param event 頼みのイベント（詳細はワークスペース ID）
     */
    const handler = (event: Event) => {
      const workspaceId = (event as CustomEvent<string>).detail;
      if (workspaceId !== workspace.id || database === null) return;
      if (selection.database !== database || selection.names.size === 0) return;
      event.preventDefault();
      openSql(workspace.id, selectSql(database, [...selection.names], dialect));
    };
    window.addEventListener(CREATE_SELECT_EVENT, handler);
    return () => window.removeEventListener(CREATE_SELECT_EVENT, handler);
  }, [workspace.id, database, dialect, selection, openSql]);

  /**
   * テーブルのクリックで選択を更新する。スキーマを読み直した後は、前の選択を引き継がない。
   *
   * @param database DB 名
   * @param name テーブル名
   * @param visibleNames その DB で表示中のテーブル名（表示順）
   * @param event クリックの修飾キー
   */
  const selectTable = (
    database: string,
    name: string,
    visibleNames: string[],
    event: SelectionModifiers,
  ) => {
    const mode = selectionModeOf(event, platform);
    if (mode === null) return;
    const schemaVersion = workspace.schemaVersion;
    setSelectionState((current) => ({
      schemaVersion,
      selection: nextSchemaSelection(
        current.schemaVersion === schemaVersion ? current.selection : EMPTY_SCHEMA_SELECTION,
        database,
        name,
        visibleNames,
        mode,
      ),
    }));
  };

  /**
   * 表示中のテーブルをすべて選ぶ。スキーマを読み直した後は、前の選択の起点を引き継がない。
   *
   * @param database DB 名
   * @param visibleNames その DB で表示中のテーブル名（表示順）
   */
  const selectAllTables = (database: string, visibleNames: string[]) => {
    const schemaVersion = workspace.schemaVersion;
    setSelectionState((current) => ({
      schemaVersion,
      selection: selectAllSchemaSelection(
        current.schemaVersion === schemaVersion ? current.selection : EMPTY_SCHEMA_SELECTION,
        database,
        visibleNames,
      ),
    }));
  };

  useEffect(() => {
    let cancelled = false;
    api
      .schemaDatabases(sessionId)
      .then((databases) => !cancelled && update(workspace.id, { databases }))
      .catch((error) => !cancelled && toast.error(errorMessage(error)));
    return () => {
      cancelled = true;
    };
  }, [sessionId, workspace.id, workspace.schemaVersion, update]);

  return (
    <div data-ui="schema-tree" className="flex h-full flex-col">
      <div className="flex shrink-0 items-center gap-1 px-2.5 pt-1 pb-2">
        <Input
          data-ui="search"
          className="h-7 text-xs"
          placeholder="テーブルを絞り込む"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
        <Button
          size="icon"
          variant="ghost"
          title="再読み込み"
          onClick={() => update(workspace.id, { schemaVersion: workspace.schemaVersion + 1 })}
        >
          <RefreshCw size={14} />
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-1.5 pb-2 text-[13px]">
        {database === null ? (
          <div className="flex flex-col items-start gap-2 px-2 py-1 text-xs text-muted">
            データベースが選ばれていません。
            <Button size="sm" onClick={() => openDatabaseSwitcher(workspace)}>
              DB を選ぶ…
            </Button>
          </div>
        ) : (
          <TableList
            key={`${sessionId}:${workspace.schemaVersion}:${database}`}
            workspace={workspace}
            database={database}
            filter={filter.trim().toLowerCase()}
            selectedNames={
              selection.database === database ? selection.names : EMPTY_SCHEMA_SELECTION.names
            }
            onSelectTable={(name, visibleNames, event) =>
              selectTable(database, name, visibleNames, event)
            }
            onSelectAll={(visibleNames) => selectAllTables(database, visibleNames)}
            onExport={onExport}
            onExportSelection={() =>
              onExport({ kind: "database", sessionId, database, tables: [...selection.names] })
            }
          />
        )}
      </div>
    </div>
  );
}
