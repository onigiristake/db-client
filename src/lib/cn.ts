import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

/**
 * クラス名をまとめ、Tailwind の重複指定は後のものを優先する。
 *
 * @param inputs クラス名や条件付きのクラス名
 * @returns まとめたクラス名
 */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
