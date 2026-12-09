export interface BuiltinSkin {
  id: string;
  name: string;
  css: string;
}

export const SIMPLE_SKIN_ID = "simple";

export const BUILTIN_SKINS: readonly BuiltinSkin[] = [
  { id: SIMPLE_SKIN_ID, name: "Simple", css: "" },
];

const SKIN_STYLE_ID = "app-skin-css";

/**
 * 組み込みの見た目を ID で探す。
 *
 * @param id 見た目の ID
 * @returns 組み込みの見た目。未知の ID（以前の版で保存した、今はない見た目など）なら undefined
 */
export function findBuiltinSkin(id: string): BuiltinSkin | undefined {
  return BUILTIN_SKINS.find((skin) => skin.id === id);
}

/**
 * 見た目の CSS を画面に入れる。`<style>` が head の末尾になければ末尾に置き直し、アプリや CodeMirror の CSS より後に効くようにする。
 * 中身は textContent で入れるので、CSS の中の文字列が HTML として読まれることはない。
 *
 * @param css 見た目の CSS（Simple は空文字）
 */
export function applySkinCss(css: string): void {
  const style =
    (document.getElementById(SKIN_STYLE_ID) as HTMLStyleElement | null) ??
    Object.assign(document.createElement("style"), { id: SKIN_STYLE_ID });
  if (document.head.lastElementChild !== style) document.head.appendChild(style);
  if (style.textContent !== css) style.textContent = css;
}
