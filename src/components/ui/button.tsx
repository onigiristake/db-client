import type { ButtonHTMLAttributes } from "react";
import { cn } from "../../lib/cn";

type Variant = "primary" | "secondary" | "ghost" | "danger";
type Size = "sm" | "md" | "icon";

const VARIANT_CLASSES: Record<Variant, string> = {
  primary: "bg-accent text-accent-fg",
  secondary: "border border-border bg-transparent text-fg hover:bg-row-hover",
  ghost: "bg-transparent text-fg hover:bg-row-hover",
  danger: "bg-danger text-danger-fg",
};

const SIZE_CLASSES: Record<Size, string> = {
  sm: "h-7 px-3 text-xs gap-1",
  md: "h-8 px-3.5 text-sm gap-1.5",
  icon: "h-7 w-7 justify-center",
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
}

/**
 * テーマの色に合わせたボタン。
 *
 * @param props 見た目の種類・大きさとボタンの属性
 * @returns ボタン要素
 */
export function Button({
  variant = "secondary",
  size = "md",
  className,
  type,
  ...props
}: ButtonProps) {
  return (
    <button
      type={type ?? "button"}
      data-variant={variant}
      className={cn(
        "inline-flex shrink-0 items-center font-medium whitespace-nowrap transition disabled:pointer-events-none disabled:opacity-50",
        VARIANT_CLASSES[variant],
        SIZE_CLASSES[size],
        className,
      )}
      {...props}
    />
  );
}
