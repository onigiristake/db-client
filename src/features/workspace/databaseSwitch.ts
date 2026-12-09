import { toast } from "../../components/ui/toast";
import { useDatabaseSwitcher } from "../../stores/databaseSwitcher";
import type { Workspace } from "../../stores/workspaces";

/**
 * DB を切り替える一覧を開く。SQLite の接続では切り替えられないので、知らせるだけにする。
 *
 * @param workspace 切り替えるワークスペース
 */
export function openDatabaseSwitcher(workspace: Workspace): void {
  if (workspace.session.dialect !== "mysql") {
    toast.info("SQLite の接続では DB を切り替えられません");
    return;
  }
  useDatabaseSwitcher.getState().open(workspace.id);
}
