use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use crate::access::Access;
use crate::config::model::SslMode;
use crate::config::row_keys::RowKey;
use crate::db::dump::{
    DumpObject, DumpOptions, DumpPlan, DumpProgress, DumpSummary, EXPORT_PROGRESS_EVENT,
    ProgressFn, create_dump_sink, select_columns,
};
use crate::db::edit::{ChangeSet, ColumnKind, column_kind, plan_changes};
use crate::db::export::{ExportFormat, ExportOptions, ExportSummary, create_sink};
use crate::db::ident::{Dialect, qualified, quote_ident};
use crate::db::mysqldump::{
    self, DumpJob, MysqldumpOptions, MysqldumpSummary, SSL_VERIFY_UNSUPPORTED, check_tool_path,
};
use crate::db::{
    DbConnection, StatementResult, TableDetail, TableInfo, TableKind, TableRows, TableRowsRequest,
};
use crate::error::{AppError, AppResult};
use crate::history::{HistoryStore, NewHistoryEntry};
use crate::state::AppState;

const DEFAULT_EXPORT_TABLE: &str = "exported";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecuteResponse {
    pub results: Vec<StatementResult>,
    pub current_database: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyResponse {
    pub statements: Vec<String>,
    pub applied: bool,
    pub affected_rows: u64,
}

/// DB（スキーマ）の一覧を返す。
///
/// 引数: `state` はアプリの状態、`session_id` はセッション ID。
/// 戻り値: DB 名の一覧。
#[tauri::command]
pub async fn schema_databases(
    state: State<'_, AppState>,
    session_id: String,
) -> AppResult<Vec<String>> {
    state.sessions.get(&session_id).await?.db.databases().await
}

/// エディタ用の接続の今の DB を切り替える（MySQL・MariaDB のみ）。DB を切り替えるたびに履歴が増えないよう、履歴には残さない。
///
/// 引数: `state` はアプリの状態、`session_id` はセッション ID、`database` は切り替え先の DB 名。
/// 戻り値: 切り替えた後の今の DB。
#[tauri::command]
pub async fn schema_use_database(
    state: State<'_, AppState>,
    session_id: String,
    database: String,
) -> AppResult<Option<String>> {
    let session = state.sessions.get(&session_id).await?;
    if session.db.dialect() != Dialect::Mysql {
        return Err(AppError::invalid(
            "SQLite の接続では DB を切り替えられません",
        ));
    }
    let statement = format!("USE {}", quote_ident(Dialect::Mysql, &database));
    let results = session.db.execute(vec![statement], 0).await;
    if let Some(error) = results.into_iter().find_map(|result| result.error) {
        return Err(error);
    }
    session.db.current_database().await
}

/// テーブルとビューの一覧を返す。
///
/// 引数: `state` はアプリの状態、`session_id` はセッション ID、`database` は DB 名。
/// 戻り値: テーブルの一覧。
#[tauri::command]
pub async fn schema_tables(
    state: State<'_, AppState>,
    session_id: String,
    database: String,
) -> AppResult<Vec<TableInfo>> {
    state
        .sessions
        .get(&session_id)
        .await?
        .db
        .tables(&database)
        .await
}

/// テーブルの構造を返す。
///
/// 引数: `state` はアプリの状態、`session_id` はセッション ID、`database` は DB 名、`table` はテーブル名。
/// 戻り値: 列・インデックス・編集用のキー列。
#[tauri::command]
pub async fn schema_table_detail(
    state: State<'_, AppState>,
    session_id: String,
    database: String,
    table: String,
) -> AppResult<TableDetail> {
    state
        .sessions
        .get(&session_id)
        .await?
        .db
        .table_detail(&database, &table)
        .await
}

/// テーブルの CREATE 文を返す。
///
/// 引数: `state` はアプリの状態、`session_id` はセッション ID、`database` は DB 名、`table` はテーブル名。
/// 戻り値: CREATE 文。
#[tauri::command]
pub async fn schema_ddl(
    state: State<'_, AppState>,
    session_id: String,
    database: String,
    table: String,
) -> AppResult<String> {
    state
        .sessions
        .get(&session_id)
        .await?
        .db
        .ddl(&database, &table)
        .await
}

/// SQL 補完用のテーブル名と列名を返す。
///
/// 引数: `state` はアプリの状態、`session_id` はセッション ID、`database` は DB 名。
/// 戻り値: テーブル名から列名の一覧への対応。
#[tauri::command]
pub async fn schema_completion(
    state: State<'_, AppState>,
    session_id: String,
    database: String,
) -> AppResult<BTreeMap<String, Vec<String>>> {
    state
        .sessions
        .get(&session_id)
        .await?
        .db
        .completion(&database)
        .await
}

/// セッションの接続に効いている制限（接続に付けたプロファイル）を求める。接続定義が見つからなければ、すべて禁止にする。
///
/// 引数: `state` はアプリの状態、`connection_id` は接続定義の ID。
/// 戻り値: プロファイル名と制限。
fn access_of(state: &AppState, connection_id: &str) -> Access {
    match state.connections.get(connection_id) {
        Ok(connection) => Access::of(
            &state.settings.get(),
            connection.access_profile_id.as_deref(),
        ),
        Err(_) => Access::unknown_connection(),
    }
}

/// SQL を実行し、設定に応じて履歴に残す。接続のプロファイルで禁止されている文が 1 つでもあれば、どの文も実行しない。
/// 書き込みとスキーマの変更を両方禁止しているときは、エディタ用の接続を DB の読み取り専用モードにしてから実行する。
///
/// 引数: `state` はアプリの状態、`session_id` はセッション ID、`statements` は 1 文ずつの SQL。
/// 戻り値: 文ごとの結果と、実行後に選ばれている DB。
#[tauri::command]
pub async fn query_execute(
    state: State<'_, AppState>,
    session_id: String,
    statements: Vec<String>,
) -> AppResult<ExecuteResponse> {
    let statements: Vec<String> = statements
        .into_iter()
        .filter(|sql| !sql.trim().is_empty())
        .collect();
    if statements.is_empty() {
        return Err(AppError::invalid("実行する SQL がありません"));
    }
    let session = state.sessions.get(&session_id).await?;
    let access = access_of(&state, &session.connection_id);
    access.check_statements(session.db.dialect(), &statements)?;
    session.db.set_read_only(access.read_only_mode()).await?;
    let settings = state.settings.get();
    let results = session
        .db
        .execute(statements.clone(), settings.row_limit as usize)
        .await;
    if settings.history_enabled {
        let entries: Vec<NewHistoryEntry> = results
            .iter()
            .filter_map(|result| {
                statements.get(result.index).map(|sql| NewHistoryEntry {
                    sql: sql.clone(),
                    elapsed_ms: result.elapsed_ms,
                    success: result.error.is_none(),
                })
            })
            .collect();
        record_history(
            state.history.clone(),
            session.connection_id.clone(),
            entries,
        )
        .await;
    }
    let current_database = match session.db.current_database().await {
        Ok(database) => database,
        Err(err) => {
            tracing::warn!("現在の DB を取得できません: {err}");
            None
        }
    };
    Ok(ExecuteResponse {
        results,
        current_database,
    })
}

/// 実行中のクエリを止める。
///
/// 引数: `state` はアプリの状態、`session_id` はセッション ID。
/// 戻り値: 成功時は `()`。
#[tauri::command]
pub async fn query_cancel(state: State<'_, AppState>, session_id: String) -> AppResult<()> {
    state.sessions.get(&session_id).await?.db.cancel().await
}

/// テーブルデータ画面の 1 ページ分を返す。
///
/// 引数: `state` はアプリの状態、`session_id` はセッション ID、`request` は条件。
/// 戻り値: 行と編集用のキー列。
#[tauri::command]
pub async fn table_rows(
    state: State<'_, AppState>,
    session_id: String,
    request: TableRowsRequest,
) -> AppResult<TableRows> {
    state
        .sessions
        .get(&session_id)
        .await?
        .db
        .table_rows(&request)
        .await
}

/// 主キー（または NOT NULL のユニークキー）のないテーブルで、行を特定する列の保存済みの一覧を返す。
///
/// 引数: `state` はアプリの状態。
/// 戻り値: 接続・DB・テーブルごとの列。
#[tauri::command]
pub fn row_keys_get(state: State<'_, AppState>) -> Vec<RowKey> {
    state.row_keys.list()
}

/// 主キー（または NOT NULL のユニークキー）のないテーブルで、行を特定する列を保存する。列が空なら保存を取り除く。
/// 保存する前に、テーブルであること・主キーやユニークキーがないこと・列がすべてテーブルにあることを確かめる。
///
/// 引数: `state` はアプリの状態、`session_id` はセッション ID、`database` は DB 名、`table` はテーブル名、
/// `columns` は列名の並び。
/// 戻り値: 保存した後の一覧。
#[tauri::command]
pub async fn row_key_save(
    state: State<'_, AppState>,
    session_id: String,
    database: String,
    table: String,
    columns: Vec<String>,
) -> AppResult<Vec<RowKey>> {
    let session = state.sessions.get(&session_id).await?;
    if !columns.is_empty() {
        let detail = session.db.table_detail(&database, &table).await?;
        check_row_key(&detail, &columns)?;
    }
    state
        .row_keys
        .set(&session.connection_id, &database, &table, columns)
}

/// 行を特定する列を設定できるテーブルか、列がすべてテーブルにあるかを確かめる。
///
/// 引数: `detail` はテーブルの構造、`columns` は列名の並び。
/// 戻り値: 設定できれば `()`。
fn check_row_key(detail: &TableDetail, columns: &[String]) -> AppResult<()> {
    if detail.kind != TableKind::Table {
        return Err(AppError::invalid(
            "ビューには行を特定する列を設定できません",
        ));
    }
    if !detail.key_columns.is_empty() {
        return Err(AppError::invalid(
            "主キー（または NOT NULL のユニークキー）があるテーブルには、行を特定する列を設定できません",
        ));
    }
    if let Some(missing) = columns
        .iter()
        .find(|column| !detail.columns.iter().any(|info| &info.name == *column))
    {
        return Err(AppError::invalid(format!(
            "列 {missing} がテーブルにありません"
        )));
    }
    Ok(())
}

/// 編集で行を特定するキー列を決める。主キー（または NOT NULL のユニークキー）があればそれを使い、
/// なければテーブルに限って、保存してある行を特定する列を使う。
///
/// 引数: `detail` はテーブルの構造、`saved` は保存してある行を特定する列。
/// 戻り値: キー列（なければ空）。
fn expected_key_columns(detail: &TableDetail, saved: Option<Vec<String>>) -> Vec<String> {
    if !detail.key_columns.is_empty() {
        return detail.key_columns.clone();
    }
    match detail.kind {
        TableKind::Table => saved.unwrap_or_default(),
        TableKind::View => Vec::new(),
    }
}

/// テーブルデータの編集が許されているかを確かめる。セッションで禁止を一時的に解除していれば、プロファイルの禁止を見ない。
///
/// 引数: `access` は接続に効いている制限、`unlocked` はセッションで解除しているか。
/// 戻り値: 許されていれば `()`。禁止されていればプロファイル名を添えた `Invalid`。
fn check_data_edit(access: &Access, unlocked: bool) -> AppResult<()> {
    if unlocked {
        Ok(())
    } else {
        access.check_data_edit()
    }
}

/// 編集内容を SQL にし、`preview` なら SQL だけを返し、そうでなければトランザクションで適用する。
/// 接続のプロファイルでテーブルデータの編集を禁止していれば、確認も適用も拒む（セッションで一時的に解除していれば許す）。
/// 行の特定には主キー（または NOT NULL のユニークキー）を使い、なければ保存してある行を特定する列を使う。
///
/// 引数: `state` はアプリの状態、`session_id` はセッション ID、`change_set` は編集内容、`preview` は確認だけか。
/// 戻り値: 生成した SQL と適用の結果。
#[tauri::command]
pub async fn table_apply_changes(
    state: State<'_, AppState>,
    session_id: String,
    change_set: ChangeSet,
    preview: bool,
) -> AppResult<ApplyResponse> {
    let session = state.sessions.get(&session_id).await?;
    check_data_edit(
        &access_of(&state, &session.connection_id),
        session.data_edit_unlocked(),
    )?;
    let dialect = session.db.dialect();
    let detail = session
        .db
        .table_detail(&change_set.database, &change_set.table)
        .await?;
    let saved = state.row_keys.get(
        &session.connection_id,
        &change_set.database,
        &change_set.table,
    );
    if change_set.key_columns != expected_key_columns(&detail, saved) {
        return Err(AppError::invalid(if detail.key_columns.is_empty() {
            "行を特定する列の設定が変わっています。再読み込みしてから編集してください"
        } else {
            "テーブルの主キーが変わっています。再読み込みしてから編集してください"
        }));
    }
    let columns: HashMap<String, ColumnKind> = detail
        .columns
        .iter()
        .map(|column| (column.name.clone(), column_kind(dialect, &column.data_type)))
        .collect();
    let planned = plan_changes(dialect, &change_set, &columns)?;
    let statements: Vec<String> = planned.iter().map(|p| p.preview.clone()).collect();
    if preview {
        return Ok(ApplyResponse {
            statements,
            applied: false,
            affected_rows: 0,
        });
    }
    let affected_rows = session.db.apply(planned).await?;
    if state.settings.get().history_enabled {
        let entry = NewHistoryEntry {
            sql: statements.join(";\n"),
            elapsed_ms: 0,
            success: true,
        };
        record_history(
            state.history.clone(),
            session.connection_id.clone(),
            vec![entry],
        )
        .await;
    }
    Ok(ApplyResponse {
        statements,
        applied: true,
        affected_rows,
    })
}

/// SQL の結果をファイルに書き出す。失敗したら書きかけのファイルを消す。
/// SQL を実行し直すため、接続のプロファイルで禁止されている文なら実行しない。
///
/// 引数: `state` はアプリの状態、`session_id` はセッション ID、`sql` は SELECT 文、`options` は形式と保存先。
/// 戻り値: 書いた行数と保存先。
#[tauri::command]
pub async fn export_query(
    state: State<'_, AppState>,
    session_id: String,
    sql: String,
    options: ExportOptions,
) -> AppResult<ExportSummary> {
    let session = state.sessions.get(&session_id).await?;
    access_of(&state, &session.connection_id)
        .check_statements(session.db.dialect(), std::slice::from_ref(&sql))?;
    let sink = create_sink(&options, session.db.dialect(), DEFAULT_EXPORT_TABLE, None)?;
    finish_export(session.db.export(sql, sink).await, &options)
}

/// テーブル全体をファイルに書き出す。SQL 形式では CREATE 文を付けられる。生成列は指定に従って除き、
/// 指定がなければ SQL 形式だけ除く（生成列には INSERT できないため）。ビューは SQL 形式では書き出さない。
///
/// 引数: `state` はアプリの状態、`session_id` はセッション ID、`database` は DB 名、`table` はテーブル名、`options` は形式と保存先。
/// 戻り値: 書いた行数と保存先。
#[tauri::command]
pub async fn export_table(
    state: State<'_, AppState>,
    session_id: String,
    database: String,
    table: String,
    options: ExportOptions,
) -> AppResult<ExportSummary> {
    let session = state.sessions.get(&session_id).await?;
    let dialect = session.db.dialect();
    let sql_format = options.format == ExportFormat::Sql;
    let exclude_generated = options.exclude_generated.unwrap_or(sql_format);
    let select_list = if sql_format || exclude_generated {
        let detail = session.db.table_detail(&database, &table).await?;
        if sql_format && detail.kind == TableKind::View {
            return Err(AppError::invalid(
                "ビューは SQL（INSERT 文）形式では書き出せません。CSV か JSON を選んでください",
            ));
        }
        let columns: Vec<(String, bool)> = detail
            .columns
            .iter()
            .map(|column| (column.name.clone(), column.generated))
            .collect();
        select_columns(dialect, &table, &columns, exclude_generated)?
    } else {
        "*".to_owned()
    };
    let ddl = if options.include_ddl && sql_format {
        Some(session.db.ddl_parts(&database, &table).await?)
    } else {
        None
    };
    let sink = create_sink(&options, dialect, &table, ddl)?;
    let sql = format!(
        "SELECT {select_list} FROM {}",
        qualified(dialect, &database, &table)
    );
    finish_export(session.db.export(sql, sink).await, &options)
}

/// DB（スキーマ）を、指定したテーブル・ビューごと 1 つのファイル（SQL・JSON・CSV を入れた ZIP）に書き出す。
/// 構造を含めない SQL ではビューを書けないため、対象から外して数える。
/// 1 つ書き始めるごとに進み具合をイベントで知らせ、`export_cancel` で中止できる。中止・失敗したら既存のファイルは残す。
///
/// 引数: `app` はイベントの送り先、`state` はアプリの状態、`session_id` はセッション ID、`database` は DB 名、
/// `options` は形式・保存先・対象・オプション。
/// 戻り値: 書いた数と行数と保存先。
#[tauri::command]
pub async fn export_database(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    database: String,
    options: DumpOptions,
) -> AppResult<DumpSummary> {
    if options.objects.is_empty() {
        return Err(AppError::invalid("書き出すテーブルを選んでください"));
    }
    let session = state.sessions.get(&session_id).await?;
    let mut objects = plan_objects(session.db.tables(&database).await?, &options.objects)?;
    if options.format == ExportFormat::Sql {
        objects = drop_views_without_ddl(objects, options.include_ddl)?;
    }
    let registration = state.dumps.register(&options.export_id, &session_id)?;
    let sink = create_dump_sink(&options, session.db.dialect(), &database)?;
    let total = objects.len();
    let progress = progress_notifier(app, options.export_id.clone(), total);
    let plan = DumpPlan {
        database,
        objects,
        exclude_generated: options.exclude_generated,
    };
    let rows = session
        .db
        .dump(plan, sink, registration.control(), progress)
        .await?;
    Ok(DumpSummary {
        objects: total,
        rows,
        path: options.path,
    })
}

/// 選んだテーブル・ビューを、PC の mysqldump で 1 つの SQL ファイルに書き出す（MySQL・MariaDB の接続のみ）。
/// mysqldump の場所は設定から読み、SSL で証明書を検証する接続では使わない。構造を含めないときはビューを外す。
/// 書き始めたテーブル・ビューごとに進み具合をイベントで知らせ、`export_cancel` で中止できる。中止・失敗したら既存のファイルは残す。
///
/// 引数: `app` はイベントの送り先、`state` はアプリの状態、`session_id` はセッション ID、`database` は DB 名、
/// `options` は保存先・対象・オプション・追加の引数。
/// 戻り値: 書いた数と保存先。
#[tauri::command]
pub async fn export_mysqldump(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    database: String,
    options: MysqldumpOptions,
) -> AppResult<MysqldumpSummary> {
    if options.objects.is_empty() {
        return Err(AppError::invalid("書き出すテーブルを選んでください"));
    }
    let tool = check_tool_path(
        state
            .settings
            .get()
            .mysqldump_path
            .as_deref()
            .unwrap_or_default(),
    )?;
    let session = state.sessions.get(&session_id).await?;
    let DbConnection::Mysql(db) = &session.db else {
        return Err(AppError::invalid(
            "Dump は MySQL・MariaDB の接続でだけ使えます",
        ));
    };
    let client = db.client_params();
    if client.ssl_mode == SslMode::Verify {
        return Err(AppError::invalid(SSL_VERIFY_UNSUPPORTED));
    }
    let objects = drop_views_without_ddl(
        plan_objects(session.db.tables(&database).await?, &options.objects)?,
        options.include_ddl,
    )?;
    let registration = state.dumps.register(&options.export_id, &session_id)?;
    let progress = progress_notifier(app, options.export_id.clone(), objects.len());
    let path = options.path.clone();
    let control = registration.control();
    let job = DumpJob {
        tool,
        client,
        database,
        objects,
        options,
    };
    let written =
        tokio::task::spawn_blocking(move || mysqldump::run(job, control, progress)).await??;
    Ok(MysqldumpSummary {
        objects: written,
        path,
    })
}

/// 設定画面で指定された mysqldump の版を調べる。ファイル名が mysqldump・mariadb-dump のものだけ実行する。
///
/// 引数: `path` は mysqldump の場所。
/// 戻り値: `--version` の出力の 1 行目。
#[tauri::command]
pub async fn mysqldump_version(path: String) -> AppResult<String> {
    let tool = check_tool_path(&path)?;
    let info = tokio::task::spawn_blocking(move || mysqldump::tool_info(&tool)).await??;
    Ok(info.version)
}

/// 実行中の DB の書き出しを中止する。すでに終わっていれば何もしない。
///
/// 引数: `state` はアプリの状態、`export_id` は書き出しの ID。
/// 戻り値: 成功時は `()`。
#[tauri::command]
pub async fn export_cancel(state: State<'_, AppState>, export_id: String) -> AppResult<()> {
    let Some((session_id, control)) = state.dumps.get(&export_id) else {
        return Ok(());
    };
    control.cancel();
    if let Ok(session) = state.sessions.get(&session_id).await {
        session.db.cancel_dump(&control).await;
    }
    Ok(())
}

/// 構造（CREATE 文）を含めない SQL ではビューを書けないため、対象からビューを外す。構造を含めるならそのまま返す。
///
/// 引数: `objects` は書き出す対象、`include_ddl` は構造を含めるか。
/// 戻り値: 書き出す対象。ビューを外して空になったらエラー。
fn drop_views_without_ddl(
    mut objects: Vec<DumpObject>,
    include_ddl: bool,
) -> AppResult<Vec<DumpObject>> {
    if include_ddl {
        return Ok(objects);
    }
    objects.retain(|object| object.kind == TableKind::Table);
    if objects.is_empty() {
        return Err(AppError::invalid(
            "構造（CREATE 文）を含めない SQL では、ビューは書き出せません。テーブルを選ぶか、構造を含めてください",
        ));
    }
    Ok(objects)
}

/// 書き出しの進み具合をイベントで知らせる関数を作る。
///
/// 引数: `app` はイベントの送り先、`export_id` は書き出しの ID、`total` は対象の数。
/// 戻り値: 書き終えた数と書き始めた名前を受け取って知らせる関数。
fn progress_notifier(app: AppHandle, export_id: String, total: usize) -> ProgressFn {
    Arc::new(move |done, name| {
        let payload = DumpProgress {
            export_id: export_id.clone(),
            done,
            total,
            name: name.to_owned(),
        };
        if let Err(err) = app.emit(EXPORT_PROGRESS_EVENT, payload) {
            tracing::warn!("書き出しの進み具合を通知できません: {err}");
        }
    })
}

/// 指定された名前を DB にあるテーブル・ビューと突き合わせ、テーブル → ビューの順（それぞれ名前順）に並べる。
///
/// 引数: `available` は DB にあるテーブル・ビュー、`requested` は書き出す名前。
/// 戻り値: 書き出す順の対象。見つからない名前があればエラー。
fn plan_objects(available: Vec<TableInfo>, requested: &[String]) -> AppResult<Vec<DumpObject>> {
    let wanted: HashSet<&str> = requested.iter().map(String::as_str).collect();
    let missing: Vec<&str> = {
        let known: HashSet<&str> = available.iter().map(|info| info.name.as_str()).collect();
        wanted
            .iter()
            .copied()
            .filter(|name| !known.contains(name))
            .collect()
    };
    if !missing.is_empty() {
        let mut missing = missing;
        missing.sort_unstable();
        return Err(AppError::not_found(format!(
            "見つからないテーブル・ビューがあります: {}",
            missing.join(", ")
        )));
    }
    let mut objects: Vec<DumpObject> = available
        .into_iter()
        .filter(|info| wanted.contains(info.name.as_str()))
        .map(|info| DumpObject {
            name: info.name,
            kind: info.kind,
        })
        .collect();
    objects.sort_by(|a, b| {
        (a.kind == TableKind::View)
            .cmp(&(b.kind == TableKind::View))
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(objects)
}

/// エクスポートの結果をまとめる。失敗した場合、書きかけの一時ファイルは書き出し役が消し、既存のファイルは残る。
///
/// 引数: `result` は書いた行数か、エラー、`options` は保存先。
/// 戻り値: 書いた行数と保存先。
fn finish_export(result: AppResult<u64>, options: &ExportOptions) -> AppResult<ExportSummary> {
    result.map(|rows| ExportSummary {
        rows,
        path: options.path.clone(),
    })
}

/// 履歴を別スレッドで記録する。記録できなくても実行結果は返すため、失敗はログに残す。
///
/// 引数: `history` は履歴ストア、`connection_id` は接続定義の ID、`entries` は記録する履歴。
async fn record_history(
    history: std::sync::Arc<HistoryStore>,
    connection_id: String,
    entries: Vec<NewHistoryEntry>,
) {
    let result =
        tokio::task::spawn_blocking(move || history.record_batch(&connection_id, &entries)).await;
    match result {
        Ok(Ok(())) => {}
        Ok(Err(err)) => tracing::warn!("履歴を記録できません: {err}"),
        Err(err) => tracing::warn!("履歴を記録できません: {err}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// テスト用のテーブル・ビューの一覧を作る。
    ///
    /// 戻り値: ビュー 1 つとテーブル 2 つ。
    fn available() -> Vec<TableInfo> {
        vec![
            TableInfo {
                name: "a_view".into(),
                kind: TableKind::View,
            },
            TableInfo {
                name: "orders".into(),
                kind: TableKind::Table,
            },
            TableInfo {
                name: "customers".into(),
                kind: TableKind::Table,
            },
        ]
    }

    /// テーブル → ビューの順（それぞれ名前順）に並べ、指定されていないものは除くことを確かめる。
    #[test]
    fn plans_tables_before_views() {
        let requested = vec![
            "a_view".to_owned(),
            "orders".to_owned(),
            "customers".to_owned(),
        ];
        let names: Vec<String> = plan_objects(available(), &requested)
            .unwrap()
            .into_iter()
            .map(|object| object.name)
            .collect();
        assert_eq!(names, vec!["customers", "orders", "a_view"]);
        let only = plan_objects(available(), &["orders".to_owned()]).unwrap();
        assert_eq!(only.len(), 1);
    }

    /// DB にない名前が指定されたらエラーにすることを確かめる。
    #[test]
    fn rejects_unknown_objects() {
        let err = plan_objects(available(), &["orders".to_owned(), "nope".to_owned()]).unwrap_err();
        assert!(err.message.contains("nope"));
    }

    /// テスト用のテーブルの構造を作る。
    ///
    /// 引数: `kind` はテーブルかビューか、`key_columns` はキー列。
    /// 戻り値: 列 `order_id`・`version`・`memo` を持つ構造。
    fn detail(kind: TableKind, key_columns: &[&str]) -> TableDetail {
        let column = |name: &str| crate::db::ColumnInfo {
            name: name.to_owned(),
            data_type: "int".to_owned(),
            nullable: true,
            default_value: None,
            primary_key: false,
            auto_increment: false,
            generated: false,
            comment: None,
        };
        TableDetail {
            kind,
            columns: vec![column("order_id"), column("version"), column("memo")],
            indexes: Vec::new(),
            key_columns: key_columns.iter().map(|c| (*c).to_owned()).collect(),
        }
    }

    /// 主キーがあればそれを、なければテーブルに限って保存してある列を使うことを確かめる。
    #[test]
    fn picks_expected_key_columns() {
        let saved = || Some(vec!["order_id".to_owned(), "version".to_owned()]);
        assert_eq!(
            expected_key_columns(&detail(TableKind::Table, &["memo"]), saved()),
            vec!["memo"]
        );
        assert_eq!(
            expected_key_columns(&detail(TableKind::Table, &[]), saved()),
            vec!["order_id", "version"]
        );
        assert!(expected_key_columns(&detail(TableKind::Table, &[]), None).is_empty());
        assert!(expected_key_columns(&detail(TableKind::View, &[]), saved()).is_empty());
    }

    /// 行を特定する列は、主キーのないテーブルの、実在する列にだけ設定できることを確かめる。
    #[test]
    fn checks_row_key_target() {
        let columns = vec!["order_id".to_owned(), "version".to_owned()];
        assert!(check_row_key(&detail(TableKind::Table, &[]), &columns).is_ok());
        assert!(check_row_key(&detail(TableKind::View, &[]), &columns).is_err());
        assert!(check_row_key(&detail(TableKind::Table, &["memo"]), &columns).is_err());
        let err = check_row_key(&detail(TableKind::Table, &[]), &["nope".to_owned()]).unwrap_err();
        assert!(err.message.contains("nope"));
    }

    /// テーブルデータの編集の禁止は、セッションで一時的に解除しているときだけ見ないことを確かめる。
    #[test]
    fn skips_data_edit_denial_only_when_unlocked() {
        let denied = Access {
            profile_name: Some("読み取り専用".into()),
            restrictions: crate::config::settings::Restrictions::all(),
        };
        let allowed = Access {
            profile_name: None,
            restrictions: crate::config::settings::Restrictions::default(),
        };
        assert!(check_data_edit(&denied, false).is_err());
        assert!(check_data_edit(&denied, true).is_ok());
        assert!(check_data_edit(&allowed, false).is_ok());
    }
}
