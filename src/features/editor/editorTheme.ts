import { EditorView } from "@codemirror/view";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import type { Extension } from "@codemirror/state";

const MONO_FONT = 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace';

/**
 * テーマの CSS 変数を参照するエディタの見た目。接続のテーマを切り替えると、エディタも追従する。
 * 背景と行番号の欄は透明にして、下のパネルの色を見せる。
 */
export const editorTheme: Extension[] = [
  EditorView.theme({
    "&": {
      height: "100%",
      backgroundColor: "var(--bg)",
      color: "var(--fg)",
      fontSize: "13px",
    },
    ".cm-scroller": { fontFamily: MONO_FONT, lineHeight: "1.5" },
    ".cm-content": { caretColor: "var(--caret)" },
    ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--caret)" },
    "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
      backgroundColor: "var(--selection) !important",
    },
    ".cm-gutters": {
      backgroundColor: "transparent",
      color: "var(--muted)",
      borderRight: "none",
    },
    ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--row-hover) 70%, transparent)" },
    ".cm-activeLineGutter": { backgroundColor: "var(--row-hover)" },
    ".cm-matchingBracket": {
      backgroundColor: "var(--accent-soft)",
      outline: "1px solid var(--accent)",
    },
    ".cm-tooltip": {
      backgroundColor: "var(--elevated)",
      color: "var(--fg)",
      border: "1px solid var(--border)",
      borderRadius: "0",
    },
    ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
      backgroundColor: "var(--accent)",
      color: "var(--accent-fg)",
    },
    ".cm-panels": { backgroundColor: "var(--panel)", color: "var(--fg)" },
    ".cm-searchMatch": { backgroundColor: "var(--edited)" },
  }),
  syntaxHighlighting(
    HighlightStyle.define([
      { tag: [tags.keyword, tags.operatorKeyword], color: "var(--syn-keyword)", fontWeight: "600" },
      { tag: [tags.typeName, tags.standard(tags.name)], color: "var(--syn-keyword)" },
      { tag: [tags.string, tags.special(tags.string)], color: "var(--syn-string)" },
      { tag: [tags.number, tags.bool, tags.null], color: "var(--syn-number)" },
      {
        tag: [tags.comment, tags.lineComment, tags.blockComment],
        color: "var(--syn-comment)",
        fontStyle: "italic",
      },
      { tag: [tags.operator, tags.punctuation], color: "var(--syn-operator)" },
    ]),
  ),
];
