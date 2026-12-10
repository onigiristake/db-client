import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, ArrowUp } from "lucide-react";
import type { CellValue, ColumnMeta } from "../../lib/ipc";
import { cn } from "../../lib/cn";
import { isImeComposing } from "../../lib/ime";
import { copyText } from "../../lib/clipboard";
import { ContextMenu, type MenuItem } from "../../components/ui/menu";
import { Dialog } from "../../components/ui/dialog";
import { Button } from "../../components/ui/button";
import { toast } from "../../components/ui/toast";
import { cellText, isTruncated, toTsv } from "./cellText";
import { tabTarget } from "./cellNavigation";

const ROW_HEIGHT = 24;
const HEADER_HEIGHT = 30;
const GUTTER_WIDTH = 52;
const MIN_COLUMN_WIDTH = 60;
const MAX_COLUMN_WIDTH = 360;
const CHAR_WIDTH = 7.4;
const CELL_PADDING = 20;
const SAMPLE_ROWS = 50;
const MAX_SAMPLE_CHARS = 60;
const LONG_TEXT_DISPLAY_CHARS = 200;
const MAX_TITLE_LENGTH = 500;
const ROW_OVERSCAN = 12;
const COLUMN_OVERSCAN = 4;
const MULTILINE = /[\r\n]/;
const TRUNCATED_COPY_NOTICE =
  "長い文字列・バイナリは、画面に届いている先頭部分だけをコピーしました";

export interface GridRow {
  cells: CellValue[];
  status?: "added" | "deleted";
  edited?: ReadonlySet<number>;
}

export interface CellPos {
  row: number;
  col: number;
}

interface Selection {
  anchor: CellPos;
  focus: CellPos;
}

interface EditingCell extends CellPos {
  value: string;
}

interface ViewerState {
  title: string;
  value: string;
  truncated: boolean;
  editAt: CellPos | null;
}

/**
 * 見出しと先頭の行の文字数から、列の初期幅を決める。
 *
 * @param columns 列
 * @param rows 行
 * @returns 列ごとの幅（px）
 */
function initialWidths(columns: ColumnMeta[], rows: GridRow[]): number[] {
  return columns.map((column, index) => {
    let longest = Math.max(column.name.length, column.typeName.length + 2);
    for (const row of rows.slice(0, SAMPLE_ROWS)) {
      longest = Math.max(longest, Math.min(cellText(row.cells[index]).length, MAX_SAMPLE_CHARS));
    }
    return Math.min(
      MAX_COLUMN_WIDTH,
      Math.max(MIN_COLUMN_WIDTH, longest * CHAR_WIDTH + CELL_PADDING),
    );
  });
}

/**
 * 選択範囲の上下左右の端を返す。
 *
 * @param selection 選択範囲
 * @returns 行と列の最小・最大
 */
function bounds(selection: Selection) {
  return {
    top: Math.min(selection.anchor.row, selection.focus.row),
    bottom: Math.max(selection.anchor.row, selection.focus.row),
    left: Math.min(selection.anchor.col, selection.focus.col),
    right: Math.max(selection.anchor.col, selection.focus.col),
  };
}

/**
 * セルの値を表示用の要素にする。NULL・長い文字列・バイナリは区別して見せる。
 *
 * @param value セルの値
 * @returns 表示する要素
 */
function renderValue(value: CellValue | undefined) {
  if (value === null || value === undefined) {
    return <span className="text-muted italic">NULL</span>;
  }
  if (typeof value === "string") return value.replace(/[\r\n]+/g, " ⏎ ");
  if (value.kind === "longText") {
    return (
      <>
        {value.preview.slice(0, LONG_TEXT_DISPLAY_CHARS)}
        <span className="text-muted"> …（{value.length.toLocaleString()} 文字）</span>
      </>
    );
  }
  return (
    <span className="text-muted">
      0x{value.hex}
      {isTruncated(value) ? "…" : ""} ({value.length.toLocaleString()} bytes)
    </span>
  );
}

/**
 * 値をクリップボードへ入れ、先頭部分だけの値を含んでいたら知らせる。
 *
 * @param text コピーする文字列
 * @param truncated 切り詰められた値を含むか
 */
async function copyWithNotice(text: string, truncated: boolean): Promise<void> {
  if ((await copyText(text)) && truncated) toast.info(TRUNCATED_COPY_NOTICE);
}

/**
 * 行と列を仮想化した結果グリッド。範囲選択・コピー・並べ替え・列幅の変更・セル編集に対応する。
 * Tab（Shift+Tab）で右（左）のセルへ移り、セルの編集中なら値を確定して、移った先を続けて編集する。
 * 右クリックメニューには、コピー・表示・編集の項目の後ろに、呼び出し側から渡した項目を足せる。
 *
 * @param props 列・行・編集可否と編集時の処理・並べ替えの状態・選択行の通知先・右クリックメニューに足す項目
 * @returns グリッド
 */
export function ResultGrid({
  columns,
  rows,
  canEdit,
  onEdit,
  sort,
  onSort,
  onSelectedRowsChange,
  extraMenuItems,
}: {
  columns: ColumnMeta[];
  rows: GridRow[];
  canEdit?: (row: number, col: number) => boolean;
  onEdit?: (row: number, col: number, value: string | null) => void;
  sort?: { column: string; descending: boolean } | null;
  onSort?: (column: string) => void;
  onSelectedRowsChange?: (rows: number[]) => void;
  extraMenuItems?: MenuItem[];
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const columnsKey = columns.map((c) => c.name).join("\u0000");
  const [widthsFor, setWidthsFor] = useState(columnsKey);
  const [widths, setWidths] = useState(() => initialWidths(columns, rows));
  const [selection, setSelection] = useState<Selection | null>(null);
  const [editing, setEditing] = useState<EditingCell | null>(null);
  const [viewer, setViewer] = useState<ViewerState | null>(null);
  const draggingRef = useRef(false);
  const editFinishedRef = useRef(false);
  const editDirtyRef = useRef(false);
  const pendingMenuEditRef = useRef<CellPos | null>(null);

  if (widthsFor !== columnsKey) {
    setWidthsFor(columnsKey);
    setWidths(initialWidths(columns, rows));
    setSelection(null);
    setEditing(null);
  }

  const rowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: ROW_OVERSCAN,
    paddingStart: HEADER_HEIGHT,
    scrollPaddingStart: HEADER_HEIGHT,
  });
  const columnVirtualizer = useVirtualizer({
    horizontal: true,
    count: columns.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => widths[index] ?? MIN_COLUMN_WIDTH,
    overscan: COLUMN_OVERSCAN,
    paddingStart: GUTTER_WIDTH,
    scrollPaddingStart: GUTTER_WIDTH,
  });

  useEffect(() => {
    columnVirtualizer.measure();
  }, [widths, columnVirtualizer]);

  useEffect(() => {
    /**
     * ドラッグによる範囲選択を終える。
     */
    const stopDragging = () => {
      draggingRef.current = false;
    };
    window.addEventListener("mouseup", stopDragging);
    return () => window.removeEventListener("mouseup", stopDragging);
  }, []);

  const selectedRows = useMemo(() => {
    if (!selection) return [];
    const { top, bottom } = bounds(selection);
    return Array.from({ length: bottom - top + 1 }, (_, i) => top + i);
  }, [selection]);

  useEffect(() => {
    onSelectedRowsChange?.(selectedRows);
  }, [selectedRows, onSelectedRowsChange]);

  /**
   * 選択範囲の値を TSV にしてクリップボードへ入れる。
   */
  const copySelection = useCallback(async () => {
    if (!selection) return;
    const { top, bottom, left, right } = bounds(selection);
    const block = rows.slice(top, bottom + 1).map((row) => row.cells.slice(left, right + 1));
    await copyWithNotice(toTsv(block), block.flat().some(isTruncated));
  }, [rows, selection]);

  /**
   * 指定したセルを表示範囲に入れる。
   *
   * @param pos セルの位置
   */
  const reveal = (pos: CellPos) => {
    rowVirtualizer.scrollToIndex(pos.row);
    columnVirtualizer.scrollToIndex(pos.col);
  };

  /**
   * 値の表示ダイアログを開く。
   *
   * @param pos セルの位置
   * @param editable ダイアログで編集させるか
   */
  const openViewer = (pos: CellPos, editable: boolean) => {
    const value = rows[pos.row]?.cells[pos.col];
    setViewer({
      title: columns[pos.col]?.name ?? "",
      value: cellText(value),
      truncated: isTruncated(value),
      editAt: editable ? pos : null,
    });
  };

  /**
   * セルをその場の入力欄で編集できるときに、入力欄に入れる初めの値を返す。
   * 編集できないセル・長い文字列・バイナリ・改行を含む値は、その場では編集できない。
   *
   * @param pos セルの位置
   * @returns 入力欄に入れる値（NULL は空文字）。その場で編集できなければ null
   */
  const inlineEditValue = (pos: CellPos): string | null => {
    if (!(canEdit?.(pos.row, pos.col) ?? false)) return null;
    const value = rows[pos.row]?.cells[pos.col];
    if (value === null) return "";
    return typeof value === "string" && !MULTILINE.test(value) ? value : null;
  };

  /**
   * セルをその場の入力欄で編集し始める。
   *
   * @param pos セルの位置
   * @param value 入力欄に入れる初めの値
   */
  const beginInlineEdit = (pos: CellPos, value: string) => {
    editFinishedRef.current = false;
    editDirtyRef.current = false;
    setEditing({ ...pos, value });
  };

  /**
   * セルの編集を始める。改行を含む値はダイアログで、編集できないセルは値の表示で開く。
   *
   * @param pos セルの位置
   */
  const startEdit = (pos: CellPos) => {
    const initial = inlineEditValue(pos);
    if (initial !== null) {
      beginInlineEdit(pos, initial);
      return;
    }
    const value = rows[pos.row]?.cells[pos.col];
    openViewer(pos, (canEdit?.(pos.row, pos.col) ?? false) && typeof value === "string");
  };

  /**
   * セル内の編集を終える。値を書き換えていたときだけ確定し、取り消しや無変更なら何もしない。
   * キー操作で終えたときだけグリッドにフォーカスを戻す（別の欄へ移ったときは、移った先のフォーカスを奪わない）。
   *
   * @param value 入力された値（取り消しなら null）
   * @param refocus グリッドにフォーカスを戻すか
   */
  const finishEdit = (value: string | null, refocus: boolean) => {
    if (editFinishedRef.current || !editing) return;
    editFinishedRef.current = true;
    if (value !== null && editDirtyRef.current) onEdit?.(editing.row, editing.col, value);
    setEditing(null);
    if (refocus) scrollRef.current?.focus();
  };

  /**
   * 編集中に Tab（Shift+Tab）を押したとき、値を確定して右（左）のセルへ移る（行の端では次（前）の行へ回り込む）。
   * 移った先がその場で編集できるセルなら続けて編集し、そうでなければ選ぶだけにしてグリッドにフォーカスを戻す。
   * 表の最後（最初）のセルでは、確定だけしてグリッドにフォーカスを戻す。
   *
   * @param value 入力された値
   * @param backward Shift+Tab で左へ移るか
   */
  const tabFromEdit = (value: string, backward: boolean) => {
    if (!editing) return;
    const next = tabTarget(editing, rows.length, columns.length, backward);
    const nextValue = next ? inlineEditValue(next) : null;
    finishEdit(value, nextValue === null);
    if (!next) return;
    setSelection({ anchor: next, focus: next });
    reveal(next);
    if (nextValue !== null) beginInlineEdit(next, nextValue);
  };

  /**
   * メニューが閉じてフォーカスが戻るときに、メニューで選んだ編集を始める。
   * メニューを開いている間はフォーカスがメニューに閉じ込められ、入力欄がすぐ閉じてしまうため、閉じた後に始める。
   *
   * @param event フォーカスを戻すイベント
   */
  const onMenuCloseAutoFocus = (event: Event) => {
    const pos = pendingMenuEditRef.current;
    if (!pos) return;
    pendingMenuEditRef.current = null;
    event.preventDefault();
    startEdit(pos);
  };

  /**
   * キー操作（移動・範囲選択・全選択・コピー・編集開始）を処理する。⌘A（Ctrl+A）ですべてのセルを選ぶ。
   * Tab（Shift+Tab）は右（左）のセルへ移り、行の端では次（前）の行へ回り込む。表の最後（最初）のセルでは、
   * グリッドの外へフォーカスを移せるよう、ブラウザの既定の動きに任せる。
   *
   * @param event キーボードイベント
   */
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (editing) return;
    const command = event.metaKey || event.ctrlKey;
    if (command && event.key.toLowerCase() === "c") {
      event.preventDefault();
      void copySelection();
      return;
    }
    if (command && event.key.toLowerCase() === "a") {
      event.preventDefault();
      if (rows.length === 0 || columns.length === 0) return;
      setSelection({
        anchor: { row: 0, col: 0 },
        focus: { row: rows.length - 1, col: columns.length - 1 },
      });
      return;
    }
    if (!selection || rows.length === 0 || columns.length === 0) return;
    if (event.key === "Tab" && !command && !event.altKey) {
      const next = tabTarget(selection.focus, rows.length, columns.length, event.shiftKey);
      if (!next) return;
      event.preventDefault();
      setSelection({ anchor: next, focus: next });
      reveal(next);
      return;
    }
    const delta: Record<string, CellPos> = {
      ArrowUp: { row: -1, col: 0 },
      ArrowDown: { row: 1, col: 0 },
      ArrowLeft: { row: 0, col: -1 },
      ArrowRight: { row: 0, col: 1 },
    };
    const move = delta[event.key];
    if (move) {
      event.preventDefault();
      const focus = {
        row: Math.min(rows.length - 1, Math.max(0, selection.focus.row + move.row)),
        col: Math.min(columns.length - 1, Math.max(0, selection.focus.col + move.col)),
      };
      setSelection({ anchor: event.shiftKey ? selection.anchor : focus, focus });
      reveal(focus);
      return;
    }
    if (event.key === "Enter" || event.key === "F2") {
      event.preventDefault();
      startEdit(selection.focus);
    }
  };

  /**
   * セルを押したときに選択を始める。右クリックは選択範囲の外のときだけ選び直す。
   *
   * @param event マウスイベント
   * @param pos セルの位置
   */
  const onCellMouseDown = (event: MouseEvent, pos: CellPos) => {
    if (event.button === 2) {
      if (selection) {
        const { top, bottom, left, right } = bounds(selection);
        if (pos.row >= top && pos.row <= bottom && pos.col >= left && pos.col <= right) return;
      }
      setSelection({ anchor: pos, focus: pos });
      return;
    }
    draggingRef.current = true;
    setSelection(
      event.shiftKey && selection
        ? { anchor: selection.anchor, focus: pos }
        : { anchor: pos, focus: pos },
    );
  };

  /**
   * ドラッグ中に範囲を広げる。
   *
   * @param pos セルの位置
   */
  const onCellMouseEnter = (pos: CellPos) => {
    if (draggingRef.current && selection) setSelection({ anchor: selection.anchor, focus: pos });
  };

  /**
   * 行番号を押したときに行全体を選ぶ。
   *
   * @param event マウスイベント
   * @param row 行番号
   */
  const onGutterMouseDown = (event: MouseEvent, row: number) => {
    const last = Math.max(0, columns.length - 1);
    const anchor = event.shiftKey && selection ? selection.anchor : { row, col: 0 };
    setSelection({ anchor: { row: anchor.row, col: 0 }, focus: { row, col: last } });
  };

  /**
   * 列の境界をドラッグして幅を変える。
   *
   * @param event マウスイベント
   * @param index 列番号
   */
  const startResize = (event: MouseEvent, index: number) => {
    event.preventDefault();
    event.stopPropagation();
    const startX = event.clientX;
    const startWidth = widths[index] ?? MIN_COLUMN_WIDTH;
    /**
     * マウスの移動量に合わせて列幅を変える。
     *
     * @param move マウスイベント
     */
    const onMove = (move: globalThis.MouseEvent) => {
      const next = Math.max(MIN_COLUMN_WIDTH, startWidth + move.clientX - startX);
      setWidths((current) => current.map((w, i) => (i === index ? next : w)));
    };
    /**
     * ドラッグを終えて監視をやめる。
     */
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const focusCell = selection?.focus;
  const focusValue = focusCell ? rows[focusCell.row]?.cells[focusCell.col] : undefined;
  const focusEditable =
    focusCell !== undefined && (canEdit?.(focusCell.row, focusCell.col) ?? false);
  const menuItems: MenuItem[] = [
    {
      label: "値をコピー",
      disabled: !focusCell,
      onSelect: () => void copyWithNotice(cellText(focusValue), isTruncated(focusValue)),
    },
    {
      label: "選択範囲をコピー（TSV）",
      disabled: !selection,
      onSelect: () => void copySelection(),
    },
    {
      label: "値を表示",
      disabled: !focusCell,
      onSelect: () => focusCell && openViewer(focusCell, false),
    },
  ];
  if (onEdit) {
    menuItems.push(
      {
        label: "値を編集",
        disabled: !focusEditable,
        onSelect: () => {
          pendingMenuEditRef.current = focusCell ?? null;
        },
      },
      {
        label: "NULL にする",
        disabled: !focusEditable,
        onSelect: () => focusCell && onEdit(focusCell.row, focusCell.col, null),
      },
    );
  }
  if (extraMenuItems) menuItems.push(...extraMenuItems);

  if (columns.length === 0) {
    return <div className="p-4 text-sm text-muted">列がありません</div>;
  }

  const selectionBounds = selection ? bounds(selection) : null;
  const virtualColumns = columnVirtualizer.getVirtualItems();

  return (
    <>
      <ContextMenu items={menuItems} onCloseAutoFocus={onMenuCloseAutoFocus}>
        <div
          ref={scrollRef}
          tabIndex={0}
          data-ui="grid"
          onKeyDown={onKeyDown}
          className="relative h-full overflow-auto bg-bg font-mono text-xs outline-none"
        >
          <div
            className="relative"
            style={{
              width: columnVirtualizer.getTotalSize(),
              height: rowVirtualizer.getTotalSize(),
            }}
          >
            <div className="sticky top-0 z-20 bg-panel" style={{ height: HEADER_HEIGHT }}>
              <div
                className="sticky left-0 z-30 border-r border-b border-border bg-panel"
                style={{ width: GUTTER_WIDTH, height: HEADER_HEIGHT }}
              />
              {virtualColumns.map((vc) => {
                const column = columns[vc.index]!;
                const sorted = sort?.column === column.name;
                return (
                  <div
                    key={vc.key}
                    data-ui="grid-header"
                    className={cn(
                      "absolute top-0 flex items-center gap-1 border-r border-b border-border bg-panel px-2 font-sans",
                      onSort && "cursor-pointer hover:bg-row-hover",
                    )}
                    style={{ left: vc.start, width: vc.size, height: HEADER_HEIGHT }}
                    title={`${column.name} (${column.typeName})`}
                    onClick={() => onSort?.(column.name)}
                  >
                    <span className="truncate font-semibold">{column.name}</span>
                    <span className="truncate text-[10px] text-muted">{column.typeName}</span>
                    {sorted &&
                      (sort?.descending ? (
                        <ArrowDown size={12} className="shrink-0" />
                      ) : (
                        <ArrowUp size={12} className="shrink-0" />
                      ))}
                    <div
                      className="absolute top-0 right-0 h-full w-1.5 cursor-col-resize hover:bg-accent"
                      onMouseDown={(event) => startResize(event, vc.index)}
                      onClick={(event) => event.stopPropagation()}
                    />
                  </div>
                );
              })}
            </div>
            {rowVirtualizer.getVirtualItems().map((vr) => {
              const row = rows[vr.index]!;
              const added = row.status === "added" ? "" : undefined;
              const deleted = row.status === "deleted" ? "" : undefined;
              return (
                <div
                  key={vr.key}
                  data-ui="grid-row"
                  data-added={added}
                  data-deleted={deleted}
                  className={cn(
                    "absolute left-0",
                    vr.index % 2 === 1 && "bg-row-alt",
                    row.status === "added" && "bg-added",
                    row.status === "deleted" && "bg-deleted line-through opacity-70",
                  )}
                  style={{ top: vr.start, height: ROW_HEIGHT, width: "100%" }}
                >
                  <div
                    className="sticky left-0 z-10 flex items-center justify-end border-r border-b border-border bg-panel pr-2 text-muted"
                    style={{ width: GUTTER_WIDTH, height: ROW_HEIGHT }}
                    onMouseDown={(event) => onGutterMouseDown(event, vr.index)}
                  >
                    {row.status === "added" ? "+" : vr.index + 1}
                  </div>
                  {virtualColumns.map((vc) => {
                    const column = columns[vc.index]!;
                    const value = row.cells[vc.index];
                    const pos = { row: vr.index, col: vc.index };
                    const selected =
                      selectionBounds !== null &&
                      vr.index >= selectionBounds.top &&
                      vr.index <= selectionBounds.bottom &&
                      vc.index >= selectionBounds.left &&
                      vc.index <= selectionBounds.right;
                    const isEditing = editing?.row === vr.index && editing.col === vc.index;
                    const edited = row.edited?.has(vc.index) ?? false;
                    const focused = focusCell?.row === vr.index && focusCell.col === vc.index;
                    const text =
                      typeof value === "string" && value.length <= MAX_TITLE_LENGTH
                        ? value
                        : undefined;
                    return (
                      <div
                        key={vc.key}
                        data-ui="grid-cell"
                        data-selected={selected ? "" : undefined}
                        data-focused={focused ? "" : undefined}
                        data-edited={edited ? "" : undefined}
                        data-added={added}
                        data-deleted={deleted}
                        className={cn(
                          "absolute top-0 truncate border-r border-b border-border px-2 leading-6",
                          column.numeric && "text-right",
                          edited && "bg-edited",
                          selected && "bg-selection",
                          focused && "outline outline-1 -outline-offset-1 outline-accent",
                        )}
                        style={{ left: vc.start, width: vc.size, height: ROW_HEIGHT }}
                        title={text}
                        onMouseDown={(event) => onCellMouseDown(event, pos)}
                        onMouseEnter={() => onCellMouseEnter(pos)}
                        onDoubleClick={() => startEdit(pos)}
                      >
                        {isEditing ? (
                          <input
                            autoFocus
                            defaultValue={editing.value}
                            className="absolute inset-0 border border-accent bg-elevated px-2 text-xs text-fg outline-none"
                            onChange={() => {
                              editDirtyRef.current = true;
                            }}
                            onKeyDown={(event) => {
                              event.stopPropagation();
                              if (isImeComposing(event)) return;
                              if (event.key === "Enter")
                                finishEdit(event.currentTarget.value, true);
                              if (event.key === "Escape") finishEdit(null, true);
                              if (
                                event.key === "Tab" &&
                                !event.metaKey &&
                                !event.ctrlKey &&
                                !event.altKey
                              ) {
                                event.preventDefault();
                                tabFromEdit(event.currentTarget.value, event.shiftKey);
                              }
                            }}
                            onBlur={(event) => finishEdit(event.currentTarget.value, false)}
                          />
                        ) : (
                          renderValue(value)
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
      </ContextMenu>
      {viewer && (
        <ValueDialog
          viewer={viewer}
          onClose={() => setViewer(null)}
          onSave={(value) => {
            if (viewer.editAt) onEdit?.(viewer.editAt.row, viewer.editAt.col, value);
            setViewer(null);
          }}
        />
      )}
    </>
  );
}

/**
 * セルの値を全文で表示するダイアログ。編集できる場合は複数行で書き換えられる。
 *
 * @param props 表示する値・閉じるときの処理・保存するときの処理
 * @returns ダイアログ
 */
function ValueDialog({
  viewer,
  onClose,
  onSave,
}: {
  viewer: ViewerState;
  onClose: () => void;
  onSave: (value: string) => void;
}) {
  const [draft, setDraft] = useState(viewer.value);
  const editable = viewer.editAt !== null;
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={viewer.title}
      description={
        viewer.truncated
          ? "長い値のため、先頭部分だけを表示しています"
          : editable
            ? "値を編集できます"
            : undefined
      }
      className="w-[720px]"
      footer={
        <>
          <Button onClick={() => void copyWithNotice(draft, viewer.truncated)}>コピー</Button>
          {editable ? (
            <>
              <Button onClick={onClose}>キャンセル</Button>
              <Button
                variant="primary"
                disabled={draft === viewer.value}
                onClick={() => onSave(draft)}
              >
                変更する
              </Button>
            </>
          ) : (
            <Button variant="primary" onClick={onClose}>
              閉じる
            </Button>
          )}
        </>
      }
    >
      <textarea
        readOnly={!editable}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        className="h-[50vh] w-full resize-none border border-border bg-elevated p-2 font-mono text-xs text-fg"
      />
    </Dialog>
  );
}
