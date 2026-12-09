import type {
  InputHTMLAttributes,
  ReactNode,
  SelectHTMLAttributes,
  TextareaHTMLAttributes,
} from "react";
import { useId } from "react";
import { cn } from "../../lib/cn";

const CONTROL_CLASSES =
  "w-full border border-border bg-elevated px-2.5 text-sm text-fg placeholder:text-muted focus:border-accent-text focus:outline-none disabled:opacity-60";

/**
 * 1 行の入力欄。
 *
 * @param props 入力欄の属性
 * @returns input 要素
 */
export function Input({ className, ...props }: InputHTMLAttributes<HTMLInputElement>) {
  return <input data-control className={cn(CONTROL_CLASSES, "h-8", className)} {...props} />;
}

/**
 * 複数行の入力欄。
 *
 * @param props テキストエリアの属性
 * @returns textarea 要素
 */
export function Textarea({ className, ...props }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea data-control className={cn(CONTROL_CLASSES, "py-1.5", className)} {...props} />;
}

/**
 * 選択欄（OS 標準のプルダウン）。
 *
 * @param props select の属性と選択肢
 * @returns select 要素
 */
export function Select({ className, ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  return <select data-control className={cn(CONTROL_CLASSES, "h-8", className)} {...props} />;
}

/**
 * ラベル付きのチェックボックス。
 *
 * @param props チェック状態・変更時の処理・ラベル
 * @returns label 要素
 */
export function Checkbox({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: ReactNode;
  disabled?: boolean;
}) {
  return (
    <label className={cn("inline-flex items-center gap-2 text-sm", disabled && "opacity-60")}>
      <input
        type="checkbox"
        className="h-4 w-4 accent-[var(--accent)]"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      {label}
    </label>
  );
}

/**
 * 見出しと補足を持つ入力項目のまとまり。見出しを、このまとまり（group）の読み上げ用の名前として結び付ける。
 *
 * @param props 見出し・補足・中身
 * @returns 項目の要素
 */
export function Field({
  label,
  hint,
  children,
  className,
}: {
  label: ReactNode;
  hint?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const labelId = useId();
  return (
    <div role="group" aria-labelledby={labelId} className={cn("flex flex-col gap-1", className)}>
      <span id={labelId} className="text-xs font-medium text-muted">
        {label}
      </span>
      {children}
      {hint && <span className="text-xs text-muted">{hint}</span>}
    </div>
  );
}
