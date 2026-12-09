import { useState } from "react";
import { Popover } from "radix-ui";
import { Home, Settings, Unplug, X } from "lucide-react";
import { cn } from "../lib/cn";
import { onTabKeyDown } from "../lib/tabKeyDown";
import { errorMessage, type ConnectionProfile } from "../lib/ipc";
import { toast } from "../components/ui/toast";
import { useConnections } from "../stores/connections";
import { useWorkspaces } from "../stores/workspaces";
import { accentColors } from "../themes/themes";
import { useSystemDark } from "../themes/useAppTheme";
import { ConnectionInfo } from "./ConnectionInfo";

const MIDDLE_BUTTON = 1;
const SIDEWAYS_TEXT =
  "max-h-[200px] truncate [text-orientation:sideways] [writing-mode:vertical-rl] rotate-180";

/**
 * 操作された要素が、選択中の接続のタブの中にあるかを返す。タブを押して接続情報を閉じたときに、
 * 外を押したとみなして閉じたあと、同じクリックでまた開いてしまわないようにするため。
 *
 * @param target 操作された要素
 * @returns 選択中のタブの中なら true
 */
function isInsideSelectedTab(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('[role="tab"][aria-selected="true"]') !== null;
}

/**
 * 画面左端の縦のタブの列。いちばん上に接続一覧を開くボタン（アイコンだけ）、その下に開いている接続を並べ、押すと表示を切り替える。
 * 選択中のタブをもう一度押す（Enter・Space でも）と、タブの右に接続情報を出し、もう一度押すか外を押すか Esc で閉じる。
 * 接続名は左へ 90 度回して（下から上へ読む向きで）出し、接続のタブは下から色の丸・接続名・閉じるボタンの順に並べる。
 * 接続のタブは、× か中クリックで閉じる。列の最下部に設定ボタンを置く。
 *
 * @param props 接続一覧を開く処理・設定を開く処理
 * @returns 縦のタブの列
 */
export function ConnectionRail({
  onShowConnections,
  onOpenSettings,
}: {
  onShowConnections: () => void;
  onOpenSettings: () => void;
}) {
  const workspaces = useWorkspaces((state) => state.workspaces);
  const activeId = useWorkspaces((state) => state.activeId);
  const setActive = useWorkspaces((state) => state.setActive);
  const close = useWorkspaces((state) => state.close);
  const profiles = useConnections((state) => state.profiles);
  const dark = useSystemDark();
  const [infoFor, setInfoFor] = useState<string | null>(null);

  /**
   * 接続定義の最新の内容を返す。編集で色を変えた場合も、タブの色に反映するため。
   *
   * @param connection 接続を開いたときの接続定義
   * @returns 保存済みの最新の接続定義（見つからなければ開いたときのもの）
   */
  const latestOf = (connection: ConnectionProfile) =>
    profiles.find((p) => p.id === connection.id) ?? connection;

  /**
   * 選んでいないタブなら表示を切り替え、選択中のタブなら接続情報を開閉する。
   *
   * @param id ワークスペース ID
   */
  const pressTab = (id: string) => {
    if (id !== activeId) {
      setInfoFor(null);
      setActive(id);
      return;
    }
    setInfoFor((current) => (current === id ? null : id));
  };

  /**
   * 接続を閉じる。
   *
   * @param id ワークスペース ID
   */
  const closeWorkspace = (id: string) => {
    close(id).catch((error) => toast.error(errorMessage(error)));
  };

  return (
    <nav
      aria-label="画面の切り替え"
      data-rail
      className="flex w-10 shrink-0 flex-col items-center gap-1 overflow-y-auto p-1"
    >
      <button
        type="button"
        data-rail-home
        aria-label="接続一覧"
        aria-haspopup="dialog"
        title="接続一覧"
        className="flex h-8 w-8 shrink-0 items-center justify-center text-muted hover:bg-row-hover"
        onClick={onShowConnections}
      >
        <Home size={15} />
      </button>
      <div
        role="tablist"
        aria-orientation="vertical"
        className="flex w-full flex-1 flex-col items-center gap-1"
      >
        {workspaces.map((workspace) => {
          const selected = workspace.id === activeId;
          const accent = accentColors(latestOf(workspace.connection), dark).accent;
          return (
            <Popover.Root
              key={workspace.id}
              open={selected && infoFor === workspace.id}
              onOpenChange={(open) => setInfoFor(open ? workspace.id : null)}
            >
              <Popover.Anchor asChild>
                <div
                  role="tab"
                  tabIndex={0}
                  aria-selected={selected}
                  aria-haspopup={selected ? "dialog" : undefined}
                  title={workspace.connection.name}
                  className={cn(
                    "group flex w-8 shrink-0 cursor-default flex-col-reverse items-center gap-1.5 pt-1 pb-3 text-sm",
                    selected
                      ? "bg-accent font-semibold text-accent-fg"
                      : "text-muted hover:bg-row-hover hover:text-fg",
                  )}
                  onKeyDown={(event) => onTabKeyDown(event, () => pressTab(workspace.id))}
                  onClick={() => pressTab(workspace.id)}
                  onAuxClick={(event) =>
                    event.button === MIDDLE_BUTTON && closeWorkspace(workspace.id)
                  }
                >
                  <span
                    data-color-dot
                    className="h-2 w-2 shrink-0 rounded-full"
                    style={{ background: selected ? "currentColor" : accent }}
                  />
                  {workspace.lost && <Unplug size={13} className="shrink-0" />}
                  <span className={SIDEWAYS_TEXT}>{workspace.connection.name}</span>
                  <button
                    type="button"
                    data-ui="tab-close"
                    className="shrink-0 p-0.5 opacity-70 hover:bg-row-hover hover:opacity-100"
                    aria-label="接続を閉じる"
                    onClick={(event) => {
                      event.stopPropagation();
                      closeWorkspace(workspace.id);
                    }}
                  >
                    <X size={13} />
                  </button>
                </div>
              </Popover.Anchor>
              <Popover.Portal>
                <Popover.Content
                  side="right"
                  align="start"
                  sideOffset={8}
                  aria-label={`${workspace.connection.name} の接続情報`}
                  data-ui="connection-info"
                  className="ornament z-50 p-2 text-fg"
                  onInteractOutside={(event) => {
                    if (isInsideSelectedTab(event.target)) event.preventDefault();
                  }}
                >
                  <ConnectionInfo workspace={workspace} />
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>
          );
        })}
      </div>
      <button
        type="button"
        data-ui="rail-settings"
        aria-label="設定"
        title="設定"
        className="flex h-8 w-8 shrink-0 items-center justify-center text-muted hover:bg-row-hover"
        onClick={onOpenSettings}
      >
        <Settings size={15} />
      </button>
    </nav>
  );
}
