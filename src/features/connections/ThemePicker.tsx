import { useLayoutEffect, useRef, useState } from "react";
import { Check } from "lucide-react";
import { cn } from "../../lib/cn";
import {
  APPEARANCE_OPTIONS,
  COLOR_PRESETS,
  CUSTOM_THEME_ID,
  DEFAULT_CUSTOM_COLOR,
  HIGH_CONTRAST_THEME_ID,
  accentColors,
  applyTheme,
  themeLabel,
  type NormalizedThemeSpec,
} from "../../themes/themes";
import { useSystemDark } from "../../themes/useAppTheme";
import { useSkins } from "../../stores/skins";

/**
 * 色の見本のボタン。選ばれていればチェックを重ねる。
 *
 * @param props 名前・見本の色・選択中か・選んだときの処理・見本に足すクラス
 * @returns ボタン
 */
function Swatch({
  label,
  color,
  selected,
  onSelect,
  className,
}: {
  label: string;
  color: string;
  selected: boolean;
  onSelect: () => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      className="flex min-w-16 flex-col items-center gap-1 px-1 text-[11px] text-muted"
      onClick={onSelect}
    >
      <span
        className={cn(
          "flex h-9 w-9 items-center justify-center rounded-full",
          selected && "outline-2 outline-offset-2 outline-accent-text outline-solid",
          className,
        )}
        style={{ background: color }}
      >
        {selected && <Check size={16} className="text-white mix-blend-difference" />}
      </span>
      <span className={cn(selected && "font-semibold text-fg")}>{label}</span>
    </button>
  );
}

/**
 * 接続のテーマ（色と明暗）を選ぶ。色はプリセット・ハイコントラスト・任意の色から選び、選んだ結果を小さな見本で示す。
 * 見本は今の見た目（テーマの CSS）の中で、選んだ色と明暗を当てて描く。見た目が明暗を固定していれば、明暗は選べなくして知らせる。
 *
 * @param props 選択中のテーマ・変更時の処理・見本に出す接続名
 * @returns テーマの選択欄
 */
export function ThemePicker({
  value,
  onChange,
  previewName,
}: {
  value: NormalizedThemeSpec;
  onChange: (spec: NormalizedThemeSpec) => void;
  previewName: string;
}) {
  const dark = useSystemDark();
  const fixedAppearance = useSkins((state) => state.fixedAppearance);
  const appliedRevision = useSkins((state) => state.appliedRevision);
  const [customColor, setCustomColor] = useState(value.themeColor ?? DEFAULT_CUSTOM_COLOR);
  const previewRef = useRef<HTMLDivElement>(null);
  const highContrast = value.themeId === HIGH_CONTRAST_THEME_ID;
  const { themeId, themeColor, appearance } = value;

  useLayoutEffect(() => {
    if (!previewRef.current) return;
    applyTheme(
      previewRef.current,
      { themeId, themeColor, appearance },
      { systemDark: dark, translucencyAvailable: false },
    );
  }, [themeId, themeColor, appearance, dark, appliedRevision]);

  /**
   * 色を選ぶ。任意の色のときだけ色の値を持たせる。
   *
   * @param themeId 色の ID
   * @param themeColor 任意の色（それ以外は null）
   */
  const pick = (themeId: string, themeColor: string | null = null) =>
    onChange({ ...value, themeId, themeColor });

  return (
    <div className="flex flex-col gap-4">
      <section className="flex flex-col gap-2">
        <h3 className="text-xs font-medium text-muted">色</h3>
        <div className="flex flex-wrap gap-1">
          {COLOR_PRESETS.map((preset) => (
            <Swatch
              key={preset.id}
              label={preset.label}
              color={accentColors({ themeId: preset.id }, dark).accent}
              selected={value.themeId === preset.id}
              onSelect={() => pick(preset.id)}
            />
          ))}
          <Swatch
            label="ハイコントラスト"
            color="#000000"
            className="ring-2 ring-[#FFD400] ring-inset"
            selected={highContrast}
            onSelect={() => pick(HIGH_CONTRAST_THEME_ID)}
          />
          <div className="flex min-w-16 flex-col items-center gap-1 px-1 text-[11px] text-muted">
            <span
              className={cn(
                "relative flex h-9 w-9 items-center justify-center overflow-hidden rounded-full",
                value.themeId === CUSTOM_THEME_ID &&
                  "outline-2 outline-offset-2 outline-accent-text outline-solid",
              )}
              style={{ background: customColor }}
            >
              <input
                type="color"
                aria-label={value.themeId === CUSTOM_THEME_ID ? "任意の色（選択中）" : "任意の色"}
                className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                value={customColor.toLowerCase()}
                onClick={() => pick(CUSTOM_THEME_ID, customColor)}
                onChange={(event) => {
                  const color = event.target.value.toUpperCase();
                  setCustomColor(color);
                  pick(CUSTOM_THEME_ID, color);
                }}
              />
              {value.themeId === CUSTOM_THEME_ID && (
                <Check size={16} className="pointer-events-none text-white mix-blend-difference" />
              )}
            </span>
            <span className={cn(value.themeId === CUSTOM_THEME_ID && "font-semibold text-fg")}>
              任意の色
            </span>
          </div>
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <h3 className="text-xs font-medium text-muted">明暗</h3>
        <div role="group" aria-label="明暗" data-tabstrip className="flex w-fit">
          {APPEARANCE_OPTIONS.map((option) => (
            <button
              key={option.id}
              type="button"
              aria-pressed={value.appearance === option.id}
              disabled={highContrast || fixedAppearance !== null}
              className={cn(
                "h-7 px-4 text-sm disabled:opacity-40",
                value.appearance === option.id ? "font-semibold" : "text-muted hover:text-fg",
              )}
              onClick={() => onChange({ ...value, appearance: option.id })}
            >
              {option.label}
            </button>
          ))}
        </div>
        {highContrast && (
          <p className="text-xs text-muted">
            ハイコントラストは常に暗い配色で、ウィンドウを透かしません。
          </p>
        )}
        {!highContrast && fixedAppearance !== null && (
          <p className="text-xs text-muted">
            今の見た目は明暗が{fixedAppearance === "dark" ? "ダーク" : "ライト"}
            に固定されているため、明暗の指定は使いません。
          </p>
        )}
      </section>

      <section className="flex flex-col gap-2">
        <h3 className="text-xs font-medium text-muted">見本</h3>
        <div
          ref={previewRef}
          data-theme-scope
          data-ui="theme-preview"
          className="border border-border bg-window text-fg"
        >
          <div className="flex items-center border-b border-border text-[11px]">
            <span className="px-2.5 py-1 text-muted">接続一覧</span>
            <span className="max-w-[180px] truncate bg-accent px-2.5 py-1 font-semibold text-accent-fg">
              {previewName || "この接続"}
            </span>
          </div>
          <div className="flex h-24">
            <div className="glass-tint flex w-1/4 flex-col gap-1.5 border-r border-border p-2">
              <div className="h-1.5 w-3/4 bg-row-hover" />
              <div className="h-1.5 w-2/3 bg-row-hover" />
              <div className="h-1.5 w-1/2 bg-accent" />
            </div>
            <div className="surface flex-1 p-2 font-mono text-[11px] leading-4">
              <span style={{ color: "var(--syn-keyword)" }}>SELECT</span> name{" "}
              <span style={{ color: "var(--syn-keyword)" }}>FROM</span> users
              <br />
              <span style={{ color: "var(--syn-keyword)" }}>WHERE</span> id ={" "}
              <span style={{ color: "var(--syn-number)" }}>1</span>
              <br />
              <span style={{ color: "var(--syn-comment)" }}>-- {themeLabel(value)}</span>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
