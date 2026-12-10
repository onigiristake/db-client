import { memo, useCallback, useEffect, useRef, useState } from "react";
import type { EditorView } from "@codemirror/view";
import { Group, Panel, Separator } from "react-resizable-panels";
import { FastForward, Play, Save, Square, WandSparkles } from "lucide-react";
import { api, errorMessage, type Dialect, type Driver, type SavedQuery } from "../../lib/ipc";
import { Button } from "../../components/ui/button";
import { toast } from "../../components/ui/toast";
import { confirmDialog } from "../../components/ui/confirm";
import { ContextMenu } from "../../components/ui/menu";
import { copyText } from "../../lib/clipboard";
import {
  toSavedQueryLink,
  useWorkspaces,
  type QueryTab as QueryTabState,
} from "../../stores/workspaces";
import { useSettings } from "../../stores/settings";
import { useAppearance } from "../../stores/appearance";
import { formatShortcut, resolveShortcuts } from "../../app/shortcutKeys";
import { ResultsPanel, type ExecutionRecord } from "../results/ResultsPanel";
import type { ExportTarget } from "../export/ExportDialog";
import { SaveQueryDialog } from "../history/SaveQueryDialog";
import { SqlEditor, type RunMode } from "./SqlEditor";
import { splitStatements, statementAt, stripLeadingComments } from "./splitStatements";
import { formatSqlText, formatTarget } from "./formatSql";

const SCHEMA_CHANGE = /^(create|alter|drop|rename|truncate)\b/i;
const EDITOR_ACTION_CLASSES = "h-5 w-5";
const EDITOR_ACTION_ICON_SIZE = 11;

/**
 * スキーマを変える文（CREATE・ALTER・DROP など）かを返す。先頭のコメントは読み飛ばす。
 *
 * @param sql 1 文の SQL
 * @param dialect 方言
 * @returns スキーマを変える文なら true
 */
function changesSchema(sql: string, dialect: Dialect): boolean {
  return SCHEMA_CHANGE.test(stripLeadingComments(sql, dialect));
}

/**
 * SQL エディタと実行結果を上下に並べたタブ。実行・すべて実行・中止・整形・保存は、エディタの枠の中の行番号の左に、小さなアイコンのボタンで縦に並べる
 * （名前とキーはマウスを乗せると出す）。
 * エディタの右クリックは、整形・切り取り・コピー・すべて選択・名前を付けて保存のメニューにする（貼り付けは ⌘V・Ctrl+V を使う）。
 * 保存は、タブが保存クエリにひも付いていれば確認せずにその保存クエリへ上書きし、ひも付いていなければ名前を付けて保存する
 * ダイアログを開く。名前を付けて保存したら、タブをその保存クエリにひも付ける。
 * タブを開いたとき（エディタを作ったとき）と、空のタブに SQL を入れたとき（`editorFocusRequest` が増えたとき）は、
 * エディタにカーソルを置く。タブは開いたときに表示中のタブになるため、そのまま入力できる。
 * 入力のたびに他のタブが描き直されないよう、必要な値だけを受け取る。
 * 結果を編集して未適用の変更があるときに実行すると、破棄してよいかを確かめる。
 *
 * @param props ワークスペース ID・セッション・接続の種類・タブ・補完用のスキーマ・そのスキーマの DB 名・
 *   エクスポートの開始処理・保存クエリの更新通知・データの編集が禁止されている理由（禁止されていなければ null）
 * @returns クエリタブ
 */
export const QueryTab = memo(function QueryTab({
  workspaceId,
  sessionId,
  dialect,
  driver,
  connectionId,
  tab,
  schema,
  completionDatabase,
  onExport,
  onSavedQueriesChange,
  editDenial,
}: {
  workspaceId: string;
  sessionId: string;
  dialect: Dialect;
  driver: Driver;
  connectionId: string;
  tab: QueryTabState;
  schema: Record<string, string[]>;
  completionDatabase: string | null;
  onExport: (target: ExportTarget) => void;
  onSavedQueriesChange: () => void;
  editDenial: string | null;
}) {
  const setQuerySql = useWorkspaces((state) => state.setQuerySql);
  const update = useWorkspaces((state) => state.update);
  const linkSavedQuery = useWorkspaces((state) => state.linkSavedQuery);
  const [record, setRecord] = useState<ExecutionRecord | null>(null);
  const [running, setRunning] = useState(false);
  const [saveOpen, setSaveOpen] = useState(false);
  const pendingSaveAsRef = useRef(false);
  const viewRef = useRef<EditorView | null>(null);
  const platform = useAppearance((state) => state.platform);
  const runCurrentKey = useSettings(
    (state) => resolveShortcuts(state.settings.shortcuts).runCurrent,
  );
  const runAllKey = useSettings((state) => resolveShortcuts(state.settings.shortcuts).runAll);
  const formatKey = useSettings((state) => resolveShortcuts(state.settings.shortcuts).formatSql);
  const sqlFormat = useSettings((state) => state.settings.sqlFormat);
  const [hasSelection, setHasSelection] = useState(false);
  const runningRef = useRef(false);
  const runIdRef = useRef(0);
  const dirtyRef = useRef(false);
  const tabId = tab.id;
  const onDirtyChange = useCallback((dirty: boolean) => {
    dirtyRef.current = dirty;
  }, []);

  const onSqlChange = useCallback(
    (sql: string) => setQuerySql(workspaceId, tabId, sql),
    [setQuerySql, workspaceId, tabId],
  );
  const onCreateView = useCallback((view: EditorView) => {
    viewRef.current = view;
    view.focus();
  }, []);
  const editorFocusRequest = tab.editorFocusRequest;

  useEffect(() => {
    if (editorFocusRequest !== undefined) viewRef.current?.focus();
  }, [editorFocusRequest]);

  /**
   * SQL を実行し、結果と現在の DB を反映する。DDL を含むときはスキーマツリーを読み直す。実行中なら何もしない。
   * 結果に未適用の変更があれば、破棄してよいかを確かめてから実行する。
   *
   * @param statements 1 文ずつの SQL
   */
  const execute = async (statements: string[]) => {
    if (runningRef.current) return;
    if (statements.length === 0) {
      toast.info("実行する SQL がありません");
      return;
    }
    if (
      dirtyRef.current &&
      !(await confirmDialog({
        title: "未確定の変更があります",
        message: "結果に適用していない変更があります。破棄して実行しますか？",
        confirmLabel: "破棄して実行",
        danger: true,
      }))
    ) {
      return;
    }
    if (runningRef.current) return;
    runningRef.current = true;
    setRunning(true);
    try {
      const response = await api.queryExecute(sessionId, statements);
      runIdRef.current += 1;
      setRecord({ runId: runIdRef.current, statements, response });
      const latest = useWorkspaces.getState().workspaces.find((w) => w.id === workspaceId);
      if (latest) {
        update(workspaceId, {
          currentDatabase: dialect === "mysql" ? response.currentDatabase : latest.currentDatabase,
          schemaVersion: statements.some((s) => changesSchema(s, dialect))
            ? latest.schemaVersion + 1
            : latest.schemaVersion,
        });
      }
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      runningRef.current = false;
      setRunning(false);
    }
  };

  /**
   * 実行した文のうち 1 文だけを再実行し、その文の結果だけを差し替える（結果の編集を適用した後に使う）。
   * 実行中や、その間に別の実行で結果が入れ替わっていれば何もしない。
   *
   * @param resultIndex 再実行する文の番号
   */
  const refreshResult = async (resultIndex: number) => {
    const current = record;
    const sql = current?.statements[resultIndex];
    if (runningRef.current || !current || sql === undefined) return;
    runningRef.current = true;
    setRunning(true);
    try {
      const fresh = (await api.queryExecute(sessionId, [sql])).results[0];
      if (!fresh) return;
      setRecord((latest) =>
        latest && latest.runId === current.runId
          ? {
              ...latest,
              response: {
                ...latest.response,
                results: latest.response.results.map((result) =>
                  result.index === resultIndex ? { ...fresh, index: resultIndex } : result,
                ),
              },
            }
          : latest,
      );
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      runningRef.current = false;
      setRunning(false);
    }
  };

  /**
   * 選択範囲・カーソル位置の文・全文のいずれかを実行する。
   *
   * @param mode カーソル位置か全文か
   * @param view エディタ
   */
  const run = (mode: RunMode, view: EditorView | null) => {
    if (!view) return;
    const doc = view.state.doc.toString();
    const selection = view.state.selection.main;
    let statements: string[];
    if (mode === "all") {
      statements = splitStatements(doc, dialect).map((s) => s.text);
    } else if (!selection.empty) {
      statements = splitStatements(doc.slice(selection.from, selection.to), dialect).map(
        (s) => s.text,
      );
    } else {
      const current = statementAt(splitStatements(doc, dialect), selection.head);
      statements = current ? [current.text] : [];
    }
    void execute(statements);
  };

  /**
   * ボタンの説明（マウスを乗せると出す文字）を作る。キーが割り当てられていれば添える。
   *
   * @param label 操作の名前
   * @param shortcut 割り当てられたキー（なしは null）
   * @returns 説明
   */
  const describe = (label: string, shortcut: string | null) =>
    shortcut ? `${label}（${formatShortcut(shortcut, platform)}）` : label;

  /**
   * 選択範囲を、選んでいなければカーソルのある 1 文を、設定の書き方で整形する。1 回の変更なので ⌘Z で戻せる。
   * 整形できない SQL は書き換えずに理由を出す。
   *
   * @param view エディタ
   */
  const formatQuery = (view: EditorView | null) => {
    if (!view) return;
    const selection = view.state.selection.main;
    const target = formatTarget(view.state.doc.toString(), selection, dialect);
    if (!target) {
      toast.info("整形する SQL がありません");
      return;
    }
    let formatted: string;
    try {
      formatted = formatSqlText(target.text, driver, sqlFormat);
    } catch (error) {
      toast.error(`SQL を整形できません: ${errorMessage(error)}`);
      return;
    }
    view.dispatch({
      changes: { from: target.from, to: target.to, insert: formatted },
      selection: selection.empty
        ? undefined
        : { anchor: target.from, head: target.from + formatted.length },
    });
    view.focus();
  };

  /**
   * エディタの選択範囲の文字を返す。
   *
   * @returns 選択範囲の文字（選んでいなければ空）
   */
  const selectedText = () => {
    const view = viewRef.current;
    if (!view) return "";
    const { from, to } = view.state.selection.main;
    return view.state.sliceDoc(from, to);
  };

  /**
   * 選択範囲をコピーし、`cut` なら消す。
   *
   * @param cut 切り取るか
   */
  const copySelection = async (cut: boolean) => {
    const text = selectedText();
    if (!text || !(await copyText(text))) return;
    if (cut) viewRef.current?.dispatch(viewRef.current.state.replaceSelection(""));
  };

  /**
   * エディタの内容をすべて選ぶ。
   */
  const selectAll = () => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
  };

  /**
   * タブが保存クエリにひも付いていれば、エディタの SQL で確認せずに上書きする（名前と使える接続は変えない）。
   * ひも付いていなければ、名前を付けて保存するダイアログを開く。
   */
  const save = async () => {
    const link = tab.savedQuery;
    if (!link) {
      setSaveOpen(true);
      return;
    }
    try {
      await api.savedQuerySave({ ...link, sql: tab.sql, updatedAt: 0 });
      toast.success(`「${link.name}」に上書き保存しました`);
      onSavedQueriesChange();
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  /**
   * 名前を付けて保存した保存クエリにタブをひも付け、保存クエリの一覧に知らせる。
   *
   * @param saved 保存した保存クエリ
   */
  const onSavedAs = (saved: SavedQuery) => {
    linkSavedQuery(workspaceId, tabId, toSavedQueryLink(saved));
    onSavedQueriesChange();
  };

  /**
   * 右クリックのメニューが閉じてフォーカスを戻すときに、エディタにカーソルを戻す。
   * メニューで「名前を付けて保存…」を選んでいれば、そのあとでダイアログを開く。メニューで選んだときに開くと、
   * 閉じたメニューがフォーカスを戻す先がダイアログの外になり、入力欄からカーソルが外れてしまうため。
   *
   * @param event フォーカスを戻すイベント
   */
  const onMenuCloseAutoFocus = (event: Event) => {
    event.preventDefault();
    viewRef.current?.focus();
    if (!pendingSaveAsRef.current) return;
    pendingSaveAsRef.current = false;
    setSaveOpen(true);
  };

  /**
   * 実行中のクエリを止める。
   */
  const cancel = async () => {
    try {
      await api.queryCancel(sessionId);
    } catch (error) {
      toast.error(`中止できませんでした: ${errorMessage(error)}`);
    }
  };

  const saveLabel = tab.savedQuery ? `「${tab.savedQuery.name}」に上書き保存` : "保存";

  return (
    <div className="h-full">
      <Group orientation="vertical" className="h-full">
        <Panel data-ui="editor" defaultSize="45%" minSize="10%" className="surface relative flex">
          <div
            role="group"
            aria-label="クエリの操作"
            data-editor-actions
            className="flex w-8 shrink-0 flex-col items-center gap-1 pt-4"
          >
            <Button
              size="icon"
              variant="primary"
              className={EDITOR_ACTION_CLASSES}
              aria-label="実行"
              title={describe("実行", runCurrentKey)}
              disabled={running}
              onClick={() => run("current", viewRef.current)}
            >
              <Play size={EDITOR_ACTION_ICON_SIZE} />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              className={EDITOR_ACTION_CLASSES}
              aria-label="すべて実行"
              title={describe("すべて実行", runAllKey)}
              disabled={running}
              onClick={() => run("all", viewRef.current)}
            >
              <FastForward size={EDITOR_ACTION_ICON_SIZE} />
            </Button>
            {running && (
              <Button
                size="icon"
                variant="danger"
                className={EDITOR_ACTION_CLASSES}
                aria-label="中止"
                title="中止"
                onClick={() => void cancel()}
              >
                <Square size={EDITOR_ACTION_ICON_SIZE} />
              </Button>
            )}
            <span aria-hidden="true" className="my-0.5 h-px w-3 shrink-0 bg-border" />
            <Button
              size="icon"
              variant="ghost"
              className={EDITOR_ACTION_CLASSES}
              aria-label="SQL を整形"
              title={describe("SQL を整形", formatKey)}
              disabled={!tab.sql.trim()}
              onClick={() => formatQuery(viewRef.current)}
            >
              <WandSparkles size={EDITOR_ACTION_ICON_SIZE} />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              className={EDITOR_ACTION_CLASSES}
              aria-label={saveLabel}
              title={saveLabel}
              onClick={() => void save()}
              disabled={!tab.sql.trim()}
            >
              <Save size={EDITOR_ACTION_ICON_SIZE} />
            </Button>
          </div>
          <ContextMenu
            items={[
              {
                label: describe("SQL を整形", formatKey),
                onSelect: () => formatQuery(viewRef.current),
              },
              {
                label: "切り取り",
                disabled: !hasSelection,
                onSelect: () => void copySelection(true),
              },
              {
                label: "コピー",
                disabled: !hasSelection,
                onSelect: () => void copySelection(false),
              },
              { label: "すべて選択", onSelect: selectAll },
              {
                label: "名前を付けて保存…",
                disabled: !tab.sql.trim(),
                onSelect: () => {
                  pendingSaveAsRef.current = true;
                },
              },
            ]}
            onCloseAutoFocus={onMenuCloseAutoFocus}
          >
            <div
              className="min-w-0 flex-1"
              onContextMenu={() =>
                setHasSelection(!(viewRef.current?.state.selection.main.empty ?? true))
              }
            >
              <SqlEditor
                value={tab.sql}
                onChange={onSqlChange}
                driver={driver}
                schema={schema}
                database={completionDatabase}
                onRun={run}
                onFormat={formatQuery}
                onCreateView={onCreateView}
              />
            </div>
          </ContextMenu>
        </Panel>
        <Separator className="h-px outline-none" />
        <Panel data-ui="results" minSize="10%" className="surface">
          <ResultsPanel
            record={record}
            running={running}
            sessionId={sessionId}
            connectionId={connectionId}
            dialect={dialect}
            editDenial={editDenial}
            onExport={onExport}
            onRefresh={refreshResult}
            onDirtyChange={onDirtyChange}
          />
        </Panel>
      </Group>
      <SaveQueryDialog
        open={saveOpen}
        sql={tab.sql}
        connectionId={connectionId}
        onClose={() => setSaveOpen(false)}
        onSaved={onSavedAs}
      />
    </div>
  );
});
