import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { api, errorMessage, type KeywordCase, type SqlIndent } from "../../lib/ipc";
import { cn } from "../../lib/cn";
import { Button } from "../../components/ui/button";
import { WindowFrame } from "../../components/ui/windowFrame";
import { Checkbox, Field, Input, Select } from "../../components/ui/field";
import { confirmDialog } from "../../components/ui/confirm";
import { toast } from "../../components/ui/toast";
import { useSettings } from "../../stores/settings";
import { useAppearance } from "../../stores/appearance";
import { useSkins } from "../../stores/skins";
import { BUILTIN_SKINS, findBuiltinSkin } from "../../themes/skins";
import {
  customShortcuts,
  resolveShortcuts,
  shortcutProblems,
  type ShortcutAction,
} from "../../app/shortcutKeys";
import { ShortcutSettings } from "./ShortcutSettings";
import { ProfileSettings } from "./ProfileSettings";
import { LicensesDialog } from "./LicensesDialog";
import { profilesWithProblems } from "../profiles/accessProfiles";
import { MAX_ROW_LIMIT } from "../../lib/defaults";

type SettingsSection = "general" | "keymap" | "profiles";

const KEYWORD_CASE_OPTIONS: readonly { id: KeywordCase; label: string }[] = [
  { id: "upper", label: "大文字（SELECT）" },
  { id: "lower", label: "小文字（select）" },
  { id: "preserve", label: "そのまま" },
];

const INDENT_OPTIONS: readonly { id: SqlIndent; label: string }[] = [
  { id: "spaces2", label: "2 スペース" },
  { id: "spaces4", label: "4 スペース" },
  { id: "tab", label: "タブ" },
  { id: "none", label: "なし" },
];

const NEXT_KEYS = new Set(["ArrowDown", "ArrowRight"]);
const PREVIOUS_KEYS = new Set(["ArrowUp", "ArrowLeft"]);
const HORIZONTAL_DIRECTIONS = new Set(["row", "row-reverse"]);

const SECTIONS: readonly { id: SettingsSection; label: string }[] = [
  { id: "general", label: "一般" },
  { id: "keymap", label: "キーマップ" },
  { id: "profiles", label: "プロファイル" },
];

/**
 * アプリ全体の設定を変える画面。別ウィンドウ（メインの上に重ねるモーダル）の中身として出す。
 * 左に項目（一般・キーマップ・プロファイル）を並べ、右に選んだ項目の設定を出す。
 * 見た目（テーマの CSS）によって項目が横に並ぶこともあるので、読み上げ用の向きは実際の並びから決める。
 * 一般は取得上限・SQL の整形の書き方・見た目・透明効果・mysqldump の場所・履歴、キーマップは操作ごとのキー。
 * 見た目は組み込みから選ぶ（今は Simple だけ）。
 * プロファイルは接続ごとに使える機能を制限するプロファイル。保存はまとめて行う。
 * 一般の一番下の「その他」のリンクから、使っているソフトウェアのライセンスの一覧を別のダイアログで開く。
 * キーマップに重なりなどの問題や、プロファイル名に問題があれば保存できず、その項目に「要確認」を出す。キーの記録中は、Esc で閉じない。
 * 保存したら、メインに出す知らせを渡して閉じる。
 *
 * @param props 閉じるときの処理（保存して閉じるときは、メインに出す知らせを受け取る）
 * @returns 設定の画面
 */
export function SettingsDialog({ onClose }: { onClose: (notice?: string) => void }) {
  const settings = useSettings((state) => state.settings);
  const saveSettings = useSettings((state) => state.save);
  const [rowLimit, setRowLimit] = useState(String(settings.rowLimit));
  const [historyEnabled, setHistoryEnabled] = useState(settings.historyEnabled);
  const [reduceTransparency, setReduceTransparency] = useState(settings.reduceTransparency);
  const [skin, setSkin] = useState(settings.skin);
  const [mysqldumpPath, setMysqldumpPath] = useState(settings.mysqldumpPath ?? "");
  const [toolCheck, setToolCheck] = useState<{ path: string; ok: boolean; message: string } | null>(
    null,
  );
  const [checking, setChecking] = useState(false);
  const [shortcuts, setShortcuts] = useState(() => resolveShortcuts(settings.shortcuts));
  const [recording, setRecording] = useState<ShortcutAction | null>(null);
  const [profiles, setProfiles] = useState(settings.profiles);
  const [sqlFormat, setSqlFormat] = useState(settings.sqlFormat);
  const [licensesOpen, setLicensesOpen] = useState(false);
  const [section, setSection] = useState<SettingsSection>("general");
  const appliedRevision = useSkins((state) => state.appliedRevision);
  const tablistRef = useRef<HTMLDivElement>(null);
  const baseId = useId();
  const tabId = (id: SettingsSection) => `${baseId}-tab-${id}`;
  const panelId = `${baseId}-panel`;
  const platform = useAppearance((state) => state.platform);
  const hasShortcutProblems = Object.keys(shortcutProblems(shortcuts, platform)).length > 0;
  const hasProfileProblems = profilesWithProblems(profiles).size > 0;
  const sectionProblems: Record<SettingsSection, boolean> = {
    general: false,
    keymap: hasShortcutProblems,
    profiles: hasProfileProblems,
  };
  const skinKnown = findBuiltinSkin(skin) !== undefined;

  useLayoutEffect(() => {
    const tablist = tablistRef.current;
    if (!tablist) return;
    const horizontal = HORIZONTAL_DIRECTIONS.has(getComputedStyle(tablist).flexDirection);
    tablist.setAttribute("aria-orientation", horizontal ? "horizontal" : "vertical");
  }, [appliedRevision]);
  const toolPath = mysqldumpPath.trim();
  const visibleCheck = toolCheck?.path === toolPath ? toolCheck : null;

  /**
   * 設定を保存する。
   */
  const submit = async () => {
    try {
      await saveSettings({
        rowLimit: Number(rowLimit),
        historyEnabled,
        reduceTransparency,
        skin,
        mysqldumpPath: toolPath || null,
        shortcuts: customShortcuts(shortcuts),
        profiles: profiles.map((profile) => ({ ...profile, name: profile.name.trim() })),
        sqlFormat,
      });
      onClose("設定を保存しました");
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  /**
   * ファイルを選ぶダイアログで mysqldump を選ぶ。
   */
  const browseMysqldump = async () => {
    try {
      const selected = await open({ multiple: false, directory: false, title: "mysqldump を選ぶ" });
      if (typeof selected === "string") setMysqldumpPath(selected);
    } catch (error) {
      toast.error(`ファイルを選べません: ${errorMessage(error)}`);
    }
  };

  /**
   * 入力した場所の mysqldump を実行して版を確かめる。結果は確かめた場所といっしょに覚え、場所を変えたら出さない。
   */
  const checkMysqldump = async () => {
    const path = toolPath;
    setChecking(true);
    try {
      setToolCheck({ path, ok: true, message: await api.mysqldumpVersion(path) });
    } catch (error) {
      setToolCheck({ path, ok: false, message: errorMessage(error) });
    } finally {
      setChecking(false);
    }
  };

  /**
   * 表示する項目を切り替える。キーの記録中なら、記録はやめる。
   *
   * @param next 表示する項目
   */
  const selectSection = (next: SettingsSection) => {
    setRecording(null);
    setSection(next);
  };

  /**
   * 項目のタブの並びで、↑↓・←→ で前後の項目へ移る（見た目によって縦にも横にも並ぶため、両方の向きを受け付ける）。
   *
   * @param event キー操作
   */
  const onSectionKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const forward = NEXT_KEYS.has(event.key);
    if (!forward && !PREVIOUS_KEYS.has(event.key)) return;
    event.preventDefault();
    const index = SECTIONS.findIndex((item) => item.id === section);
    const step = forward ? 1 : -1;
    const next = SECTIONS[(index + step + SECTIONS.length) % SECTIONS.length]!.id;
    selectSection(next);
    document.getElementById(tabId(next))?.focus();
  };

  /**
   * すべての接続の履歴を消す。
   */
  const clearAll = async () => {
    const ok = await confirmDialog({
      title: "すべての履歴を消去",
      message: "すべての接続の実行履歴を消します。元に戻せません。",
      confirmLabel: "消去",
      danger: true,
    });
    if (!ok) return;
    try {
      const removed = await api.historyClear(null);
      toast.success(`${removed.toLocaleString()} 件の履歴を消しました`);
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  return (
    <WindowFrame
      dismissible={recording === null}
      onClose={onClose}
      footer={
        <>
          <Button onClick={() => onClose()}>キャンセル</Button>
          <Button
            variant="primary"
            disabled={hasShortcutProblems || hasProfileProblems}
            onClick={() => void submit()}
          >
            保存
          </Button>
        </>
      }
    >
      <div data-settings className="flex min-h-[460px] gap-4">
        <div
          ref={tablistRef}
          role="tablist"
          aria-label="設定の項目"
          data-tabstrip
          className="flex w-36 shrink-0 flex-col gap-1 border-r border-border pr-3"
        >
          {SECTIONS.map((item) => (
            <button
              key={item.id}
              id={tabId(item.id)}
              type="button"
              role="tab"
              aria-selected={section === item.id}
              aria-controls={panelId}
              tabIndex={section === item.id ? 0 : -1}
              className={cn(
                "flex items-center gap-1.5 px-2.5 py-1.5 text-left text-sm",
                section === item.id
                  ? "font-semibold"
                  : "text-muted hover:bg-row-hover hover:text-fg",
              )}
              onClick={() => selectSection(item.id)}
              onKeyDown={onSectionKeyDown}
            >
              <span className="min-w-0 flex-1 truncate">{item.label}</span>
              {sectionProblems[item.id] && (
                <span className="shrink-0 text-xs text-danger">要確認</span>
              )}
            </button>
          ))}
        </div>
        <div
          role="tabpanel"
          id={panelId}
          aria-labelledby={tabId(section)}
          data-settings-panel
          className="min-w-0 flex-1"
        >
          {section === "profiles" ? (
            <ProfileSettings profiles={profiles} onChange={setProfiles} />
          ) : section === "keymap" ? (
            <ShortcutSettings
              shortcuts={shortcuts}
              onChange={setShortcuts}
              recording={recording}
              onRecordingChange={setRecording}
              platform={platform}
            />
          ) : (
            <div className="flex flex-col gap-4">
              <Field
                label="クエリ結果の取得上限（行）"
                hint={`1〜${MAX_ROW_LIMIT.toLocaleString()} 行。超えた分は画面に出さず、エクスポートでは全行を書き出します`}
              >
                <Input
                  type="number"
                  min={1}
                  max={MAX_ROW_LIMIT}
                  value={rowLimit}
                  onChange={(event) => setRowLimit(event.target.value)}
                />
              </Field>
              <Field label="予約語の書き方" hint="SQL を整形したときの SELECT・FROM などの書き方">
                <Select
                  value={sqlFormat.keywordCase}
                  onChange={(event) =>
                    setSqlFormat({ ...sqlFormat, keywordCase: event.target.value as KeywordCase })
                  }
                >
                  {KEYWORD_CASE_OPTIONS.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.label}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="字下げ">
                <Select
                  value={sqlFormat.indent}
                  onChange={(event) =>
                    setSqlFormat({ ...sqlFormat, indent: event.target.value as SqlIndent })
                  }
                >
                  {INDENT_OPTIONS.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.label}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="見た目">
                <Select value={skin} onChange={(event) => setSkin(event.target.value)}>
                  {BUILTIN_SKINS.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.name}
                    </option>
                  ))}
                  {!skinKnown && (
                    <option value={skin}>見つからない見た目（Simple で表示中）</option>
                  )}
                </Select>
              </Field>
              <div data-settings-option className="flex flex-col gap-2">
                <Checkbox
                  checked={reduceTransparency}
                  onChange={setReduceTransparency}
                  label="透明効果を減らす（背景を不透明にする）"
                />
                <p className="text-xs text-muted">
                  透過に対応した見た目で、ウィンドウの透けやぼかしをなくします。文字が読みにくいときや、動作が重いときに使います。
                </p>
              </div>
              <Field
                label="mysqldump の場所"
                hint="Dump 形式のエクスポートで使います。アプリには同梱していないので、PC に入っている MySQL の mysqldump か MariaDB の mariadb-dump を指定してください。"
              >
                <div className="flex gap-2">
                  <Input
                    className="min-w-0 flex-1"
                    value={mysqldumpPath}
                    aria-label="mysqldump の場所"
                    onChange={(event) => setMysqldumpPath(event.target.value)}
                  />
                  <Button onClick={() => void browseMysqldump()}>参照…</Button>
                  <Button disabled={!toolPath || checking} onClick={() => void checkMysqldump()}>
                    {checking ? "確認中…" : "確認"}
                  </Button>
                </div>
                {visibleCheck && (
                  <p
                    role="status"
                    className={cn(
                      "text-xs break-all",
                      visibleCheck.ok ? "text-success" : "text-danger",
                    )}
                  >
                    {visibleCheck.message}
                  </p>
                )}
              </Field>
              <div data-settings-option className="flex flex-col gap-2">
                <Checkbox
                  checked={historyEnabled}
                  onChange={setHistoryEnabled}
                  label="実行した SQL を履歴に残す"
                />
                <p className="text-xs text-muted">
                  履歴には SQL の本文（条件に含めた値を含む）がこの PC
                  に保存されます。個人情報を扱う場合は記録をやめるか、こまめに消去してください。
                </p>
                <div>
                  <Button size="sm" variant="danger" onClick={() => void clearAll()}>
                    すべての履歴を消去
                  </Button>
                </div>
              </div>
              <Field label="ライセンス">
                <button
                  type="button"
                  className="w-fit text-left text-sm text-muted hover:text-fg"
                  onClick={() => setLicensesOpen(true)}
                >
                  サードパーティのライセンス
                </button>
              </Field>
            </div>
          )}
        </div>
      </div>
      {licensesOpen && <LicensesDialog onClose={() => setLicensesOpen(false)} />}
    </WindowFrame>
  );
}
