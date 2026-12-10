import { describe, expect, it } from "vitest";
import {
  EditorSelection,
  EditorState,
  type Extension,
  type SelectionRange,
} from "@codemirror/state";
import { insertNewlineWithSameIndent } from "./keepIndent";

/**
 * `|` をカーソル、`[` と `]` で囲んだ所を選択範囲として、改行のコマンドを実行する。
 *
 * @param marked カーソルと選択範囲の印を付けた内容
 * @param extensions エディタに足す拡張
 * @returns コマンドが処理したかと、実行後の内容（カーソルの位置に `|` を付ける）
 */
function pressEnter(
  marked: string,
  extensions: Extension[] = [],
): { handled: boolean; result: string } {
  const ranges: SelectionRange[] = [];
  let doc = "";
  let rangeStart = 0;
  for (const char of marked) {
    if (char === "|") ranges.push(EditorSelection.cursor(doc.length));
    else if (char === "[") rangeStart = doc.length;
    else if (char === "]") ranges.push(EditorSelection.range(rangeStart, doc.length));
    else doc += char;
  }
  let state = EditorState.create({
    doc,
    selection: EditorSelection.create(ranges),
    extensions: [EditorState.allowMultipleSelections.of(true), ...extensions],
  });
  const handled = insertNewlineWithSameIndent({
    state,
    dispatch: (transaction) => {
      state = transaction.state;
    },
  });
  let result = state.doc.toString();
  for (const range of [...state.selection.ranges].reverse()) {
    result = result.slice(0, range.head) + "|" + result.slice(range.head);
  }
  return { handled, result };
}

describe("insertNewlineWithSameIndent", () => {
  it("行末で改行すると、改行した行と同じ字下げを付ける", () => {
    expect(pressEnter("SELECT id,\n    name|").result).toBe("SELECT id,\n    name\n    |");
    expect(pressEnter("SELECT *|").result).toBe("SELECT *\n|");
  });

  it("タブの字下げはタブのまま付ける", () => {
    expect(pressEnter("SELECT\n\tid,\n\t  name|").result).toBe("SELECT\n\tid,\n\t  name\n\t  |");
  });

  it("行の途中で改行すると、カーソルの後ろの空白を消して同じ字下げを付ける", () => {
    expect(pressEnter("  SELECT a,| b").result).toBe("  SELECT a,\n  |b");
  });

  it("カーソルの前が字下げだけなら、行を字下げごと下へ送る", () => {
    expect(pressEnter("  |  foo").result).toBe("\n    |foo");
    expect(pressEnter("|    SELECT 1").result).toBe("\n    |SELECT 1");
    expect(pressEnter("SELECT\n|    id").result).toBe("SELECT\n\n    |id");
  });

  it("空白だけの行で改行すると、元の行の空白を消して新しい行に付ける", () => {
    expect(pressEnter("SELECT\n    |").result).toBe("SELECT\n\n    |");
  });

  it("括弧の間で改行すると、閉じ括弧も同じ字下げで次の行へ送る", () => {
    expect(pressEnter("  WHERE id IN (|)").result).toBe("  WHERE id IN (\n  |\n  )");
  });

  it("選択範囲を改行に置き換え、選択の始まりの行と同じ字下げを付ける", () => {
    expect(pressEnter("    SELECT [abc]def").result).toBe("    SELECT \n    |def");
    expect(pressEnter("  SELECT [a\n    FROM] t").result).toBe("  SELECT \n  |t");
  });

  it("カーソルが複数あれば、それぞれの行の字下げを付ける", () => {
    expect(pressEnter("  a|\n    b|").result).toBe("  a\n  |\n    b\n    |");
  });

  it("全角スペースは字下げとして扱わない", () => {
    expect(pressEnter("SELECT\n　id|").result).toBe("SELECT\n　id\n|");
  });

  it("読み取り専用なら何もしない", () => {
    const { handled, result } = pressEnter("  SELECT 1|", [EditorState.readOnly.of(true)]);
    expect(handled).toBe(false);
    expect(result).toBe("  SELECT 1|");
  });
});
