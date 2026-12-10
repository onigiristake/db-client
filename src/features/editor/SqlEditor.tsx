import { useEffect, useMemo, useRef } from "react";
import CodeMirror from "@uiw/react-codemirror";
import { MariaSQL, MySQL, SQLite, sql } from "@codemirror/lang-sql";
import { Prec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Driver } from "../../lib/ipc";
import { useAppearance } from "../../stores/appearance";
import { useSettings } from "../../stores/settings";
import { actionFor, resolveShortcuts, type ShortcutAction } from "../../app/shortcutKeys";
import { APP_ACTIONS, runAppAction } from "../../app/useAppShortcuts";
import { editorTheme } from "./editorTheme";
import { keepIndentOnNewline } from "./keepIndent";
import { languageSchema, sqlCompletionSource } from "./sqlCompletion";

export type RunMode = "current" | "all";

const RUN_EVENT = "sql-editor-run";
const FORMAT_EVENT = "sql-editor-format";
const EDITOR_ONLY_ACTIONS: readonly ShortcutAction[] = ["runCurrent", "runAll", "formatSql"];
const EDITOR_ACTIONS: readonly ShortcutAction[] = [...EDITOR_ONLY_ACTIONS, ...APP_ACTIONS];
const BASIC_SETUP = { foldGutter: false, highlightActiveLineGutter: true };

/**
 * 接続先に合わせた SQL の方言を返す。
 *
 * @param driver DB の種類
 * @returns CodeMirror の方言
 */
function dialectFor(driver: Driver) {
  switch (driver) {
    case "mariadb":
      return MariaSQL;
    case "sqlite":
      return SQLite;
    default:
      return MySQL;
  }
}

/**
 * 実行のショートカットを、エディタの DOM イベントとして親へ知らせる。
 *
 * @param view エディタ
 * @param mode カーソル位置か全文か
 * @returns キー操作を処理したので true
 */
function requestRun(view: EditorView, mode: RunMode): boolean {
  view.dom.dispatchEvent(new CustomEvent<RunMode>(RUN_EVENT, { detail: mode, bubbles: true }));
  return true;
}

/**
 * 整形のショートカットを、エディタの DOM イベントとして親へ知らせる。
 *
 * @param view エディタ
 * @returns キー操作を処理したので true
 */
function requestFormat(view: EditorView): boolean {
  view.dom.dispatchEvent(new CustomEvent(FORMAT_EVENT, { bubbles: true }));
  return true;
}

const shortcutKeyHandler = Prec.highest(
  EditorView.domEventHandlers({
    keydown: (event, view) => {
      if (event.isComposing) return false;
      const shortcuts = resolveShortcuts(useSettings.getState().settings.shortcuts);
      const platform = useAppearance.getState().platform;
      const action = actionFor(event, shortcuts, platform, EDITOR_ACTIONS);
      if (action === null) return false;
      if (action === "runCurrent" || action === "runAll") {
        return requestRun(view, action === "runAll" ? "all" : "current");
      }
      if (action === "formatSql") return requestFormat(view);
      if (!event.repeat) runAppAction(action);
      return true;
    },
  }),
);

/**
 * SQL エディタ。設定の実行のショートカット（既定は ⌘/Ctrl+Enter でカーソル位置の文、Shift を付けると全文）で実行し、
 * 整形のショートカット（既定は ⇧⌥F / Shift+Alt+F）で整形を親に頼む。
 * 画面全体の操作（新しいクエリタブなど）のキーも、エディタの既定のキー（⌘D など）より優先して受け取る。
 * キーは押したときの設定を読むので、設定を変えるとすぐに効く。
 * 補完は、FROM・JOIN などの位置で頭文字に合うテーブルを別名付きで先頭に出し、修飾なしの位置では文中のテーブルの列名を出す。
 * スキーマは補完用の DB の下に置くので、`db.table` と書いたテーブルやその別名でも列を出せる。
 * 改行したときは、改行した行の字下げをそのまま新しい行に付ける。
 *
 * @param props 内容・変更時の処理・方言・補完用のスキーマ（テーブル名から列名への対応）・そのスキーマの DB 名・
 *   実行時の処理・整形時の処理・エディタができたときの処理
 * @returns エディタ
 */
export function SqlEditor({
  value,
  onChange,
  driver,
  schema,
  database,
  onRun,
  onFormat,
  onCreateView,
}: {
  value: string;
  onChange: (value: string) => void;
  driver: Driver;
  schema: Record<string, string[]>;
  database: string | null;
  onRun: (mode: RunMode, view: EditorView) => void;
  onFormat: (view: EditorView) => void;
  onCreateView?: (view: EditorView) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    /**
     * 実行のショートカットを受け取り、対象のエディタを添えて親へ渡す。
     *
     * @param event エディタから届いたイベント
     */
    const handler = (event: Event) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      const view = target ? EditorView.findFromDOM(target) : null;
      if (view) onRun((event as CustomEvent<RunMode>).detail, view);
    };
    container.addEventListener(RUN_EVENT, handler);
    return () => container.removeEventListener(RUN_EVENT, handler);
  }, [onRun]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    /**
     * 整形のショートカットを受け取り、対象のエディタを添えて親へ渡す。
     *
     * @param event エディタから届いたイベント
     */
    const handler = (event: Event) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      const view = target ? EditorView.findFromDOM(target) : null;
      if (view) onFormat(view);
    };
    container.addEventListener(FORMAT_EVENT, handler);
    return () => container.removeEventListener(FORMAT_EVENT, handler);
  }, [onFormat]);

  const extensions = useMemo(() => {
    const dialect = dialectFor(driver);
    return [
      sql({ dialect, ...languageSchema(schema, database), upperCaseKeywords: true }),
      dialect.language.data.of({ autocomplete: sqlCompletionSource(dialect, schema) }),
      keepIndentOnNewline,
      shortcutKeyHandler,
      EditorView.lineWrapping,
      ...editorTheme,
    ];
  }, [driver, schema, database]);

  return (
    <div ref={containerRef} className="h-full">
      <CodeMirror
        className="h-full"
        height="100%"
        value={value}
        onChange={onChange}
        theme="none"
        extensions={extensions}
        onCreateEditor={onCreateView}
        basicSetup={BASIC_SETUP}
      />
    </div>
  );
}
