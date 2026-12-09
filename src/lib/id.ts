/**
 * 画面内で使う一意な ID を作る。
 *
 * @returns UUID 文字列
 */
export function newId(): string {
  return crypto.randomUUID();
}
