import type { ConnectionProfile, Driver } from "../../lib/ipc";

export const DRIVER_LABELS: Record<Driver, string> = {
  mysql: "MySQL",
  mariadb: "MariaDB",
  sqlite: "SQLite",
};

/**
 * 接続先を短く表す文字列を作る。
 *
 * @param profile 接続定義
 * @returns 「user@host:port」かファイルのパス
 */
export function describeTarget(profile: ConnectionProfile): string {
  if (profile.driver === "sqlite") return profile.sqlitePath ?? "";
  return `${profile.username}@${profile.host}:${profile.port}${profile.database ? `/${profile.database}` : ""}`;
}
