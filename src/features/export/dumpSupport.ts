import type { ConnectionProfile } from "../../lib/ipc";

export type DumpConnection = Pick<ConnectionProfile, "driver" | "sslMode">;

/**
 * Dump（PC の mysqldump での書き出し）の形式を選択肢に出すかを返す。MySQL・MariaDB の接続だけに出す。
 *
 * @param connection 接続定義（種類と SSL の設定）
 * @returns 出すなら true
 */
export function offersDump(connection: DumpConnection): boolean {
  return connection.driver !== "sqlite";
}

/**
 * Dump を使えない理由を返す。SQLite の接続・SSL で証明書を検証する接続・mysqldump の場所が未設定のときは使えない。
 *
 * @param connection 接続定義（種類と SSL の設定）
 * @param mysqldumpPath 設定の mysqldump の場所
 * @returns 使えない理由。使えるなら null
 */
export function dumpUnavailableReason(
  connection: DumpConnection,
  mysqldumpPath: string | null,
): string | null {
  if (!offersDump(connection)) return "Dump は MySQL・MariaDB の接続でだけ使えます。";
  if (connection.sslMode === "verify") {
    return "SSL で証明書を検証する接続では Dump を使えません（mysqldump に CA 証明書を渡せないため）。SQL 形式を使ってください。";
  }
  if (!mysqldumpPath?.trim()) return "設定で mysqldump の場所を指定してください。";
  return null;
}
