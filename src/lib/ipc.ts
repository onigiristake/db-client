import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { Appearance } from "../themes/themes";

export type Driver = "mysql" | "mariadb" | "sqlite";
export type SslMode = "disabled" | "verify" | "noVerify";
export type Dialect = "mysql" | "sqlite";

export type SshAuth =
  | { method: "agent" }
  | { method: "key"; keyPath: string; savePassphrase: boolean }
  | { method: "password"; savePassword: boolean };

export type SshHop =
  | { kind: "config"; id: string; alias: string }
  | { kind: "manual"; id: string; host: string; port: number; user: string; auth: SshAuth };

export interface ConnectionProfile {
  id: string;
  name: string;
  driver: Driver;
  host: string;
  port: number;
  username: string;
  database: string | null;
  savePassword: boolean;
  sslMode: SslMode;
  sqlitePath: string | null;
  sshHops: SshHop[];
  themeId: string;
  themeColor?: string | null;
  appearance?: Appearance | null;
  group?: string | null;
  accessProfileId?: string | null;
}

export interface Restrictions {
  sqlWrite: boolean;
  schemaChange: boolean;
  dataEdit: boolean;
}

export interface AccessProfile {
  id: string;
  name: string;
  restrictions: Restrictions;
}

export interface ConnectionPlacement {
  id: string;
  group: string | null;
}

export interface SqlFile {
  name: string;
  sql: string;
}

export interface AppError {
  kind: string;
  message: string;
}

export type WindowMaterial = "liquidGlass" | "vibrancy" | "mica" | "none";

export interface AppInfo {
  version: string;
  startupWarnings: string[];
  platform: string;
  windowMaterial: WindowMaterial;
}

export type Skin = string;

export type KeywordCase = "upper" | "lower" | "preserve";

export type SqlIndent = "spaces2" | "spaces4" | "tab";

export interface SqlFormatSettings {
  keywordCase: KeywordCase;
  indent: SqlIndent;
}

export interface Settings {
  rowLimit: number;
  historyEnabled: boolean;
  reduceTransparency: boolean;
  skin: Skin;
  mysqldumpPath: string | null;
  shortcuts: Partial<Record<string, string | null>>;
  profiles: AccessProfile[];
  sqlFormat: SqlFormatSettings;
}

export interface TestResult {
  serverVersion: string;
  elapsedMs: number;
}

export interface SessionInfo {
  sessionId: string;
  connectionId: string;
  dialect: Dialect;
  serverVersion: string;
  currentDatabase: string | null;
}

export type CellValue =
  | null
  | string
  | { kind: "longText"; preview: string; length: number }
  | { kind: "binary"; hex: string; length: number };

export interface ColumnOrigin {
  database: string;
  table: string;
  tableAlias: string;
  column: string;
}

export interface ColumnMeta {
  name: string;
  typeName: string;
  numeric: boolean;
  binary: boolean;
  origin: ColumnOrigin | null;
}

export type StatementOutput =
  | { kind: "rows"; columns: ColumnMeta[]; rows: CellValue[][]; truncated: boolean }
  | { kind: "affected"; affectedRows: number; lastInsertId: number | null; info: string };

export interface StatementResult {
  index: number;
  outputs: StatementOutput[];
  error: AppError | null;
  elapsedMs: number;
}

export interface ExecuteResponse {
  results: StatementResult[];
  currentDatabase: string | null;
}

export interface TableInfo {
  name: string;
  kind: "table" | "view";
}

export interface ColumnInfo {
  name: string;
  dataType: string;
  nullable: boolean;
  defaultValue: string | null;
  primaryKey: boolean;
  autoIncrement: boolean;
  generated: boolean;
  comment: string | null;
}

export interface IndexInfo {
  name: string;
  unique: boolean;
  primary: boolean;
  columns: string[];
}

export interface TableDetail {
  kind: "table" | "view";
  columns: ColumnInfo[];
  indexes: IndexInfo[];
  keyColumns: string[];
}

export interface TableRowsRequest {
  database: string;
  table: string;
  filter: string | null;
  orderBy: string | null;
  descending: boolean;
  limit: number;
  offset: number;
}

export interface TableRows {
  kind: "table" | "view";
  columns: ColumnMeta[];
  rows: CellValue[][];
  hasMore: boolean;
  keyColumns: string[];
  autoIncrementColumns: string[];
  generatedColumns: string[];
}

export interface FieldValue {
  column: string;
  value: string | null;
}

export type RowChange =
  | { kind: "update"; key: (string | null)[]; values: FieldValue[] }
  | { kind: "insert"; values: FieldValue[] }
  | { kind: "delete"; key: (string | null)[] };

export interface ChangeSet {
  database: string;
  table: string;
  keyColumns: string[];
  changes: RowChange[];
}

export interface ApplyResponse {
  statements: string[];
  applied: boolean;
  affectedRows: number;
}

export interface RowKey {
  connectionId: string;
  database: string;
  table: string;
  columns: string[];
}

export type ExportFormat = "csv" | "json" | "sql";

export interface ExportOptions {
  format: ExportFormat;
  path: string;
  tableName: string | null;
  includeDdl: boolean;
  excludeGenerated?: boolean | null;
}

export interface DatabaseExportOptions {
  format: ExportFormat;
  path: string;
  objects: string[];
  includeDdl: boolean;
  dropIfExists: boolean;
  excludeGenerated: boolean;
  exportId: string;
}

export interface DatabaseExportSummary {
  objects: number;
  rows: number;
  path: string;
}

export interface MysqldumpOptions {
  path: string;
  objects: string[];
  includeDdl: boolean;
  dropIfExists: boolean;
  includeTriggers: boolean;
  includeRoutines: boolean;
  extraArgs: string;
  exportId: string;
}

export interface MysqldumpSummary {
  objects: number;
  path: string;
}

export type MenuCommand = "newQuery" | "closeTab";

export const MODAL_WINDOW_LABEL = "modal";

export type ModalRequest =
  | { kind: "settings"; title: string }
  | { kind: "connectionEditor"; title: string; payload: ConnectionProfile };

export interface ModalClosed {
  notice: string | null;
}

export interface ExportProgress {
  exportId: string;
  done: number;
  total: number;
  name: string;
}

export interface ExportSummary {
  rows: number;
  path: string;
}

export interface HistoryEntry {
  id: number;
  connectionId: string;
  sql: string;
  executedAt: number;
  elapsedMs: number;
  success: boolean;
}

export interface SavedQuery {
  id: string;
  connectionId: string | null;
  name: string;
  sql: string;
  updatedAt: number;
}

export interface KbdPrompt {
  prompt: string;
  echo: boolean;
}

export type PromptRequest =
  | {
      type: "hostKey";
      host: string;
      port: number;
      algorithm: string;
      fingerprint: string;
      otherTypesKnown: boolean;
    }
  | { type: "secret"; title: string; message: string; allowSave: boolean; saveDefault: boolean }
  | {
      type: "keyboardInteractive";
      host: string;
      name: string;
      instructions: string;
      prompts: KbdPrompt[];
    };

export type PromptResponse =
  | { type: "hostKey"; accept: boolean }
  | { type: "secret"; value: string; save: boolean }
  | { type: "keyboardInteractive"; answers: string[] }
  | { type: "cancel" };

export interface PromptEvent {
  id: string;
  context: string;
  request: PromptRequest;
}

export interface SessionLostEvent {
  sessionId: string;
}

/**
 * Rust のエラー（`{ kind, message }`）や例外から、画面に出すメッセージを取り出す。
 *
 * @param error 捕まえたエラー
 * @returns 表示用のメッセージ
 */
export function errorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

/**
 * 取り消し（利用者がダイアログを閉じた）によるエラーかを返す。
 *
 * @param error 捕まえたエラー
 * @returns 取り消しなら true
 */
export function isCancelled(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as AppError).kind === "cancelled";
}

export const api = {
  /**
   * アプリのバージョンと起動時の警告を取得する。
   *
   * @returns アプリの情報
   */
  appInfo: () => invoke<AppInfo>("app_info"),
  /**
   * ウィンドウを、接続一覧だけの小さい大きさと接続画面の大きさで切り替える（まとめて 1 回で反映する）。
   *
   * @param compact 小さくするか（false なら接続画面の大きさに戻す）
   */
  windowSetCompact: (compact: boolean) => invoke<void>("window_set_compact", { compact }),
  /**
   * 接続画面の最小サイズを付ける。windowSetCompact(false) で大きさを戻したあとで呼ぶ
   * （先に付けると、最小サイズまで広がる途中が見えるため）。
   */
  windowApplyWorkspaceMinSize: () => invoke<void>("window_apply_workspace_min_size"),
  /**
   * メインの上に重ねて別ウィンドウ（設定・接続の編集）を開く。開いている間、メインは操作できない。すでに開いていれば前に出す。
   *
   * @param request 開く内容
   */
  windowOpenModal: (request: ModalRequest) => invoke<void>("window_open_modal", { request }),
  /**
   * 開いている別ウィンドウの内容を取得する。別ウィンドウが起動時に呼ぶ。
   *
   * @returns 開く内容。開いていなければ null
   */
  windowModalRequest: () => invoke<ModalRequest | null>("window_modal_request"),
  /**
   * 別ウィンドウを閉じる。閉じたあと、メインのウィンドウが notice を知らせとして出す。
   *
   * @param notice メインに出す知らせ（保存したときなど。なければ null）
   */
  windowCloseModal: (notice: string | null) => invoke<void>("window_close_modal", { notice }),
  /**
   * 保存済みの接続定義を取得する。
   *
   * @returns 接続定義の一覧
   */
  connectionsList: () => invoke<ConnectionProfile[]>("connections_list"),
  /**
   * 接続定義を保存する。
   *
   * @param profile 接続定義
   * @param password 新しく入力されたパスワード（変更なしなら null）
   * @returns 保存した接続定義
   */
  connectionSave: (profile: ConnectionProfile, password: string | null) =>
    invoke<ConnectionProfile>("connection_save", { profile, password }),
  /**
   * 接続定義と、その接続の保存パスワード・履歴・保存クエリを削除する。
   *
   * @param id 接続定義の ID
   * @returns 完了
   */
  connectionDelete: (id: string) => invoke<void>("connection_delete", { id }),
  /**
   * 接続定義を複製する（パスワードは複製しない）。
   *
   * @param id 複製元の ID
   * @returns 新しい接続定義
   */
  connectionDuplicate: (id: string) => invoke<ConnectionProfile>("connection_duplicate", { id }),
  /**
   * 接続定義の並び順とグループを変えて、まとめて保存する。
   *
   * @param placements 新しい順の接続定義の ID とグループ（全件）
   * @returns 完了
   */
  connectionsArrange: (placements: ConnectionPlacement[]) =>
    invoke<void>("connections_arrange", { placements }),
  /**
   * 入力中の接続定義で接続を試す。
   *
   * @param profile 接続定義（未保存でもよい）
   * @param password 入力中のパスワード
   * @returns サーバのバージョンと所要時間
   */
  connectionTest: (profile: ConnectionProfile, password: string | null) =>
    invoke<TestResult>("connection_test", { profile, password }),
  /**
   * DB のパスワードがキーチェーンに保存されているかを取得する（値は返さない）。
   *
   * @param connectionId 接続定義の ID
   * @returns 保存の有無
   */
  secretStatus: (connectionId: string) =>
    invoke<{ dbPasswordSaved: boolean }>("secret_status", { connectionId }),
  /**
   * キーチェーンから DB のパスワードを消す。
   *
   * @param connectionId 接続定義の ID
   * @returns 完了
   */
  secretClear: (connectionId: string) => invoke<void>("secret_clear", { connectionId }),
  /**
   * 設定を取得する。
   *
   * @returns 設定
   */
  settingsGet: () => invoke<Settings>("settings_get"),
  /**
   * 設定を保存する。
   *
   * @param settings 新しい設定
   * @returns 保存した設定
   */
  settingsSave: (settings: Settings) => invoke<Settings>("settings_save", { settings }),
  /**
   * 保存済みの接続定義で接続する。
   *
   * @param connectionId 接続定義の ID
   * @returns セッションの情報
   */
  sessionOpen: (connectionId: string) => invoke<SessionInfo>("session_open", { connectionId }),
  /**
   * セッションを閉じる。
   *
   * @param sessionId セッション ID
   * @returns 完了
   */
  sessionClose: (sessionId: string) => invoke<void>("session_close", { sessionId }),
  /**
   * テーブルデータの編集の禁止を、このセッションの間だけ解除する・戻す。接続を閉じるか再接続すると元に戻る。
   *
   * @param sessionId セッション ID
   * @param unlocked 解除するか
   * @returns 完了
   */
  sessionSetDataEditUnlocked: (sessionId: string, unlocked: boolean) =>
    invoke<void>("session_set_data_edit_unlocked", { sessionId, unlocked }),
  /**
   * 確認要求に応答する。
   *
   * @param id 確認要求の ID
   * @param response 応答
   * @returns 完了
   */
  promptRespond: (id: string, response: PromptResponse) =>
    invoke<void>("prompt_respond", { id, response }),
  /**
   * DB（スキーマ）の一覧を取得する。
   *
   * @param sessionId セッション ID
   * @returns DB 名の一覧
   */
  schemaDatabases: (sessionId: string) => invoke<string[]>("schema_databases", { sessionId }),
  /**
   * エディタ用の接続の今の DB を切り替える（MySQL・MariaDB のみ。履歴には残さない）。
   *
   * @param sessionId セッション ID
   * @param database 切り替え先の DB 名
   * @returns 切り替えた後の今の DB
   */
  schemaUseDatabase: (sessionId: string, database: string) =>
    invoke<string | null>("schema_use_database", { sessionId, database }),
  /**
   * テーブルとビューの一覧を取得する。
   *
   * @param sessionId セッション ID
   * @param database DB 名
   * @returns テーブルの一覧
   */
  schemaTables: (sessionId: string, database: string) =>
    invoke<TableInfo[]>("schema_tables", { sessionId, database }),
  /**
   * テーブルの構造を取得する。
   *
   * @param sessionId セッション ID
   * @param database DB 名
   * @param table テーブル名
   * @returns 列・インデックス・編集用のキー列
   */
  schemaTableDetail: (sessionId: string, database: string, table: string) =>
    invoke<TableDetail>("schema_table_detail", { sessionId, database, table }),
  /**
   * テーブルの CREATE 文を取得する。
   *
   * @param sessionId セッション ID
   * @param database DB 名
   * @param table テーブル名
   * @returns CREATE 文
   */
  schemaDdl: (sessionId: string, database: string, table: string) =>
    invoke<string>("schema_ddl", { sessionId, database, table }),
  /**
   * SQL 補完用のテーブル名と列名を取得する。
   *
   * @param sessionId セッション ID
   * @param database DB 名
   * @returns テーブル名から列名の一覧への対応
   */
  schemaCompletion: (sessionId: string, database: string) =>
    invoke<Record<string, string[]>>("schema_completion", { sessionId, database }),
  /**
   * SQL を実行する。
   *
   * @param sessionId セッション ID
   * @param statements 1 文ずつの SQL
   * @returns 文ごとの結果と、実行後に選ばれている DB
   */
  queryExecute: (sessionId: string, statements: string[]) =>
    invoke<ExecuteResponse>("query_execute", { sessionId, statements }),
  /**
   * 実行中のクエリを止める。
   *
   * @param sessionId セッション ID
   * @returns 完了
   */
  queryCancel: (sessionId: string) => invoke<void>("query_cancel", { sessionId }),
  /**
   * テーブルデータ画面の 1 ページ分を取得する。
   *
   * @param sessionId セッション ID
   * @param request 条件
   * @returns 行と編集用のキー列
   */
  tableRows: (sessionId: string, request: TableRowsRequest) =>
    invoke<TableRows>("table_rows", { sessionId, request }),
  /**
   * 編集内容を SQL にする（preview）か、トランザクションで適用する。
   *
   * @param sessionId セッション ID
   * @param changeSet 編集内容
   * @param preview 確認だけなら true
   * @returns 生成した SQL と適用の結果
   */
  tableApplyChanges: (sessionId: string, changeSet: ChangeSet, preview: boolean) =>
    invoke<ApplyResponse>("table_apply_changes", { sessionId, changeSet, preview }),
  /**
   * 主キーのないテーブルで、行を特定する列の保存済みの一覧を取得する。
   *
   * @returns 接続・DB・テーブルごとの列
   */
  rowKeysGet: () => invoke<RowKey[]>("row_keys_get"),
  /**
   * 主キーのないテーブルで、行を特定する列を保存する。空なら保存を取り除く。
   *
   * @param sessionId セッション ID
   * @param database DB 名
   * @param table テーブル名
   * @param columns 列名の並び
   * @returns 保存した後の一覧
   */
  rowKeySave: (sessionId: string, database: string, table: string, columns: string[]) =>
    invoke<RowKey[]>("row_key_save", { sessionId, database, table, columns }),
  /**
   * クエリの結果をファイルに書き出す。
   *
   * @param sessionId セッション ID
   * @param sql SELECT 文
   * @param options 形式と保存先
   * @returns 書いた行数と保存先
   */
  exportQuery: (sessionId: string, sql: string, options: ExportOptions) =>
    invoke<ExportSummary>("export_query", { sessionId, sql, options }),
  /**
   * テーブル全体をファイルに書き出す。
   *
   * @param sessionId セッション ID
   * @param database DB 名
   * @param table テーブル名
   * @param options 形式と保存先
   * @returns 書いた行数と保存先
   */
  exportTable: (sessionId: string, database: string, table: string, options: ExportOptions) =>
    invoke<ExportSummary>("export_table", { sessionId, database, table, options }),
  /**
   * DB を、指定したテーブル・ビューごと 1 つのファイル（SQL・JSON、CSV は ZIP）に書き出す。
   *
   * @param sessionId セッション ID
   * @param database DB 名
   * @param options 形式・保存先・対象・オプションと、進み具合・中止に使う書き出しの ID
   * @returns 書いた数・行数・保存先
   */
  exportDatabase: (sessionId: string, database: string, options: DatabaseExportOptions) =>
    invoke<DatabaseExportSummary>("export_database", { sessionId, database, options }),
  /**
   * 指定したテーブル・ビューを、PC の mysqldump で 1 つの SQL ファイルに書き出す（MySQL・MariaDB のみ）。
   * mysqldump の場所は設定のものを使う。
   *
   * @param sessionId セッション ID
   * @param database DB 名
   * @param options 保存先・対象・オプション・追加の引数と、進み具合・中止に使う書き出しの ID
   * @returns 書いた数・保存先
   */
  exportMysqldump: (sessionId: string, database: string, options: MysqldumpOptions) =>
    invoke<MysqldumpSummary>("export_mysqldump", { sessionId, database, options }),
  /**
   * mysqldump の版を調べる（設定画面の「確認」に使う）。
   *
   * @param path mysqldump の場所
   * @returns `--version` の出力の 1 行目
   */
  mysqldumpVersion: (path: string) => invoke<string>("mysqldump_version", { path }),
  /**
   * ドロップされた SQL ファイル（.sql・UTF-8・10 MB まで）を読む。
   *
   * @param path ファイルの場所
   * @returns ファイル名と中身
   */
  sqlFileRead: (path: string) => invoke<SqlFile>("sql_file_read", { path }),
  /**
   * 実行中の DB の書き出しを中止する。すでに終わっていれば何もしない。
   *
   * @param exportId 書き出しの ID
   */
  exportCancel: (exportId: string) => invoke<void>("export_cancel", { exportId }),
  /**
   * 実行履歴を新しい順に取得する。
   *
   * @param connectionId 接続定義の ID
   * @param search SQL に含まれる文字列
   * @param limit 件数の上限
   * @returns 履歴の一覧
   */
  historyList: (connectionId: string, search: string | null, limit: number) =>
    invoke<HistoryEntry[]>("history_list", { connectionId, search, limit }),
  /**
   * 実行履歴を消す。
   *
   * @param connectionId 対象の接続定義の ID（null ならすべて）
   * @returns 消した件数
   */
  historyClear: (connectionId: string | null) => invoke<number>("history_clear", { connectionId }),
  /**
   * 保存クエリの一覧を取得する。
   *
   * @param connectionId 接続定義の ID
   * @returns 保存クエリの一覧
   */
  savedQueryList: (connectionId: string) =>
    invoke<SavedQuery[]>("saved_query_list", { connectionId }),
  /**
   * 保存クエリを追加または更新する。
   *
   * @param query 保存するクエリ
   * @returns 保存したクエリ
   */
  savedQuerySave: (query: SavedQuery) => invoke<SavedQuery>("saved_query_save", { query }),
  /**
   * 保存クエリを消す。
   *
   * @param id 保存クエリの ID
   * @returns 完了
   */
  savedQueryDelete: (id: string) => invoke<void>("saved_query_delete", { id }),
};

/**
 * Rust からの確認要求を受け取る。
 *
 * @param handler 受け取ったときの処理
 * @returns 受け取りをやめる関数
 */
export function onPrompt(handler: (event: PromptEvent) => void): Promise<UnlistenFn> {
  return listen<PromptEvent>("prompt", (event) => handler(event.payload));
}

/**
 * 接続が切れたことの通知を受け取る。
 *
 * @param handler 受け取ったときの処理
 * @returns 受け取りをやめる関数
 */
export function onSessionLost(handler: (event: SessionLostEvent) => void): Promise<UnlistenFn> {
  return listen<SessionLostEvent>("session-lost", (event) => handler(event.payload));
}

/**
 * macOS のメニュー（新しいクエリ・タブを閉じる）が選ばれたことを受け取る。
 *
 * @param handler 受け取ったときの処理
 * @returns 受け取りをやめる関数
 */
export function onMenuCommand(handler: (command: MenuCommand) => void): Promise<UnlistenFn> {
  return listen<MenuCommand>("menu-command", (event) => handler(event.payload));
}

/**
 * 別ウィンドウ（設定・接続の編集）が閉じたことの通知を受け取る（メインのウィンドウだけに届く）。
 *
 * @param handler 受け取ったときの処理（保存して閉じたときは、出す知らせを受け取る）
 * @returns 受け取りをやめる関数
 */
export function onModalClosed(handler: (notice: string | null) => void): Promise<UnlistenFn> {
  return listen<ModalClosed>("modal-closed", (event) => handler(event.payload.notice));
}

/**
 * DB の書き出しの進み具合を受け取る。
 *
 * @param handler 受け取ったときの処理
 * @returns 受け取りをやめる関数
 */
export function onExportProgress(handler: (event: ExportProgress) => void): Promise<UnlistenFn> {
  return listen<ExportProgress>("export-progress", (event) => handler(event.payload));
}
