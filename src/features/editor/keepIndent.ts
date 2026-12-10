import { EditorSelection, Prec, Text, type StateCommand } from "@codemirror/state";
import { keymap } from "@codemirror/view";

const BRACKET_PAIR = /^(\(\)|\[\]|\{\})$/;
const INDENT_CHAR = /^[ \t]$/;

/**
 * 行頭の字下げ（空白とタブ）を返す。
 *
 * @param text 行の内容
 * @returns 行頭の空白とタブの並び
 */
function leadingIndent(text: string): string {
  return text.slice(0, text.search(/[^ \t]|$/));
}

/**
 * 選択範囲を改行に置き換え、新しい行に改行した行と同じ字下げを、空白とタブの文字のまま付ける。
 * カーソルの後ろの空白は消す。カーソルの前が字下げだけなら、行ごと下へ送る。
 * 括弧の間で改行したときは、閉じ括弧も同じ字下げで次の行へ送る。
 *
 * @param target エディタの状態と、変更を反映する関数
 * @returns 読み取り専用なら false、改行したら true
 */
export const insertNewlineWithSameIndent: StateCommand = ({ state, dispatch }) => {
  if (state.readOnly) return false;
  const changes = state.changeByRange((range) => {
    let { from, to } = range;
    const line = state.doc.lineAt(from);
    const indent = leadingIndent(line.text);
    const between = from === to && BRACKET_PAIR.test(state.sliceDoc(from - 1, from + 1));
    if (!between) {
      const toLine = state.doc.lineAt(to);
      while (to < toLine.to && INDENT_CHAR.test(state.sliceDoc(to, to + 1))) to++;
      if (from - line.from <= indent.length) from = line.from;
    }
    const insert = Text.of(between ? ["", indent, indent] : ["", indent]);
    return {
      changes: { from, to, insert },
      range: EditorSelection.cursor(from + insert.line(2).to),
    };
  });
  dispatch(state.update(changes, { scrollIntoView: true, userEvent: "input" }));
  return true;
};

/**
 * Enter（Shift+Enter）の改行で、改行した行と同じ字下げを新しい行に付ける。
 * エディタの既定の改行（SQL の言語定義で字下げを決める）より優先する。
 */
export const keepIndentOnNewline = Prec.high(
  keymap.of([
    { key: "Enter", run: insertNewlineWithSameIndent, shift: insertNewlineWithSameIndent },
  ]),
);
