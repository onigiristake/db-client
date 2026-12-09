import { toast } from "../components/ui/toast";

/**
 * 文字列をクリップボードへ入れる。失敗したら通知する。
 *
 * @param text コピーする文字列
 * @returns コピーできたら true
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (error) {
    toast.error(`クリップボードにコピーできません: ${String(error)}`);
    return false;
  }
}
