import type { ReactNode } from "react";
import { ContextMenu as RadixContextMenu, DropdownMenu as RadixDropdownMenu } from "radix-ui";
import { cn } from "../../lib/cn";

export interface MenuItem {
  label: string;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
}

const CONTENT_CLASSES = "ornament z-50 min-w-[180px] p-1 text-sm text-fg";

/**
 * メニューの項目の見た目を決める。
 *
 * @param item 項目
 * @returns クラス名
 */
function itemClass(item: MenuItem): string {
  return cn(
    "flex cursor-default items-center px-2.5 py-1.5 outline-none select-none data-[disabled]:opacity-50 data-[highlighted]:bg-accent-soft",
    item.danger && "text-danger",
  );
}

/**
 * ボタンを押すと開くメニュー。
 *
 * @param props 開くきっかけの要素と項目
 * @returns ドロップダウンメニュー
 */
export function DropdownMenu({ trigger, items }: { trigger: ReactNode; items: MenuItem[] }) {
  return (
    <RadixDropdownMenu.Root>
      <RadixDropdownMenu.Trigger asChild>{trigger}</RadixDropdownMenu.Trigger>
      <RadixDropdownMenu.Portal>
        <RadixDropdownMenu.Content className={CONTENT_CLASSES} align="end" sideOffset={4}>
          {items.map((item) => (
            <RadixDropdownMenu.Item
              key={item.label}
              data-danger={item.danger ? "" : undefined}
              className={itemClass(item)}
              disabled={item.disabled}
              onSelect={item.onSelect}
            >
              {item.label}
            </RadixDropdownMenu.Item>
          ))}
        </RadixDropdownMenu.Content>
      </RadixDropdownMenu.Portal>
    </RadixDropdownMenu.Root>
  );
}

/**
 * 右クリックで開くメニュー。
 *
 * @param props 対象の要素・項目・メニューが閉じてフォーカスを戻すときの処理
 * @returns コンテキストメニュー
 */
export function ContextMenu({
  children,
  items,
  onCloseAutoFocus,
}: {
  children: ReactNode;
  items: MenuItem[];
  onCloseAutoFocus?: (event: Event) => void;
}) {
  return (
    <RadixContextMenu.Root>
      <RadixContextMenu.Trigger asChild>{children}</RadixContextMenu.Trigger>
      <RadixContextMenu.Portal>
        <RadixContextMenu.Content className={CONTENT_CLASSES} onCloseAutoFocus={onCloseAutoFocus}>
          {items.map((item) => (
            <RadixContextMenu.Item
              key={item.label}
              data-danger={item.danger ? "" : undefined}
              className={itemClass(item)}
              disabled={item.disabled}
              onSelect={item.onSelect}
            >
              {item.label}
            </RadixContextMenu.Item>
          ))}
        </RadixContextMenu.Content>
      </RadixContextMenu.Portal>
    </RadixContextMenu.Root>
  );
}
