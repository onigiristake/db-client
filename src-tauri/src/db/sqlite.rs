use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};

use rusqlite::fallible_iterator::FallibleIterator;
use rusqlite::types::{Value as SqlValue, ValueRef};
use rusqlite::{Batch, Connection, InterruptHandle, OpenFlags, OptionalExtension, Statement};
use tokio::sync::oneshot;

use super::dump::{
    Cancellable, DumpControl, DumpPlan, DumpSink, ProgressFn, ordered_views, select_columns,
};
use super::edit::{ColumnKind, Param, PlannedStatement, column_kind};
use super::export::{RowSink, RowWriter};
use super::ident::{Dialect, qualified, quote_ident};
use super::value::RawCell;
use super::{
    ColumnInfo, ColumnMeta, ColumnOrigin, EXPRESSION_KEY_PART, IndexInfo, QueryOutput, ResultSet,
    StatementResult, TableDdl, TableDetail, TableInfo, TableKind, elapsed_ms, pick_key_columns,
};
use crate::error::{AppError, AppResult};

const BUSY_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_EXACT_INTEGER_FLOAT: f64 = 1e16;
const HIDDEN_VIRTUAL_TABLE_COLUMN: i64 = 1;
const HIDDEN_GENERATED_COLUMNS: [i64; 2] = [2, 3];

type Job = Box<dyn FnOnce(&mut Connection) + Send>;

struct Worker {
    sender: mpsc::Sender<Job>,
}

impl Worker {
    /// 接続を専用スレッドに移し、処理を順に受け付ける。`Connection` は Sync ではないため、スレッドをまたがせない。
    ///
    /// 引数: `conn` は SQLite の接続、`name` はスレッド名。
    /// 戻り値: 処理の受け付け役。
    fn start(conn: Connection, name: &str) -> AppResult<Self> {
        let (sender, receiver) = mpsc::channel::<Job>();
        std::thread::Builder::new()
            .name(name.to_owned())
            .spawn(move || {
                let mut conn = conn;
                while let Ok(job) = receiver.recv() {
                    job(&mut conn);
                }
            })?;
        Ok(Self { sender })
    }

    /// 専用スレッドで処理を実行し、結果を待つ。
    ///
    /// 引数: `job` は接続を使う処理。
    /// 戻り値: 処理の結果。
    async fn call<R, F>(&self, job: F) -> AppResult<R>
    where
        R: Send + 'static,
        F: FnOnce(&mut Connection) -> AppResult<R> + Send + 'static,
    {
        let (reply, receiver) = oneshot::channel();
        self.sender
            .send(Box::new(move |conn| {
                let _ = reply.send(job(conn));
            }))
            .map_err(|_| AppError::db("SQLite の接続は閉じています"))?;
        receiver
            .await
            .map_err(|_| AppError::internal("SQLite の処理が異常終了しました"))?
    }
}

pub struct SqliteDb {
    main: Worker,
    meta: Worker,
    interrupt: InterruptHandle,
    read_only: AtomicBool,
}

/// 既存の SQLite ファイルを開く。存在しないファイルは作らない。
///
/// 引数: `path` はファイルのパス。
/// 戻り値: 接続。
fn open_connection(path: &str) -> AppResult<Connection> {
    if !Path::new(path).is_file() {
        return Err(AppError::not_found(format!(
            "SQLite のファイルが見つかりません: {path}"
        )));
    }
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.busy_timeout(BUSY_TIMEOUT)?;
    Ok(conn)
}

impl SqliteDb {
    /// エディタ用とメタデータ用の 2 本の接続を開く。
    ///
    /// 引数: `path` はファイルのパス。
    /// 戻り値: 開いた SQLite。
    pub async fn open(path: String) -> AppResult<Self> {
        let (main, meta) =
            tokio::task::spawn_blocking(move || -> AppResult<(Connection, Connection)> {
                let main = open_connection(&path)?;
                main.query_row("SELECT count(*) FROM sqlite_master", [], |_| Ok(()))?;
                Ok((main, open_connection(&path)?))
            })
            .await??;
        let interrupt = main.get_interrupt_handle();
        Ok(Self {
            main: Worker::start(main, "sqlite-main")?,
            meta: Worker::start(meta, "sqlite-meta")?,
            interrupt,
            read_only: AtomicBool::new(false),
        })
    }

    /// 同梱している SQLite のバージョンを返す。
    ///
    /// 戻り値: バージョン文字列。
    pub fn version(&self) -> &'static str {
        rusqlite::version()
    }

    /// エディタ用の接続を、読み取り専用（`PRAGMA query_only`）にする・戻す。今の状態を覚えておき、変わるときだけ切り替える。
    /// 編集の適用はメタデータ用の接続で行うため、この切り替えの影響を受けない。
    ///
    /// 引数: `read_only` は読み取り専用にするか。
    /// 戻り値: 成功時は `()`。切り替えられなければエラー（呼び出し側はクエリを実行しない）。
    pub async fn set_read_only(&self, read_only: bool) -> AppResult<()> {
        if self.read_only.load(Ordering::SeqCst) == read_only {
            return Ok(());
        }
        self.main
            .call(move |conn| Ok(conn.pragma_update(None, "query_only", read_only)?))
            .await?;
        self.read_only.store(read_only, Ordering::SeqCst);
        Ok(())
    }

    /// エディタ用の接続で SQL を順に実行する。
    ///
    /// 引数: `statements` は 1 文ずつの SQL、`row_limit` は取得上限。
    /// 戻り値: 文ごとの結果。
    pub async fn execute(&self, statements: Vec<String>, row_limit: usize) -> Vec<StatementResult> {
        let count = statements.len();
        let result = self
            .main
            .call(move |conn| Ok(run_statements(conn, &statements, row_limit)))
            .await;
        match result {
            Ok(results) => results,
            Err(error) if count > 0 => vec![StatementResult {
                index: 0,
                outputs: Vec::new(),
                error: Some(error),
                elapsed_ms: 0,
            }],
            Err(_) => Vec::new(),
        }
    }

    /// 実行中のクエリを中断する。
    pub fn cancel(&self) {
        self.interrupt.interrupt();
    }

    /// メタデータ用の接続から見える DB を返す。エディタで ATTACH した DB はこの接続には付かないため、通常は main だけになる。
    ///
    /// 戻り値: スキーマ名の一覧。
    pub async fn databases(&self) -> AppResult<Vec<String>> {
        self.meta
            .call(|conn| {
                let mut stmt = conn.prepare(
                    "SELECT name FROM pragma_database_list WHERE name <> 'temp' ORDER BY seq",
                )?;
                let names = stmt
                    .query_map([], |row| row.get::<_, String>(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(names)
            })
            .await
    }

    /// テーブルとビューの一覧を返す。
    ///
    /// 引数: `database` はスキーマ名。
    /// 戻り値: テーブルの一覧。
    pub async fn tables(&self, database: &str) -> AppResult<Vec<TableInfo>> {
        let sql = format!(
            "SELECT name, type FROM {}.sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name",
            quote_ident(Dialect::Sqlite, database)
        );
        self.meta
            .call(move |conn| {
                let mut stmt = conn.prepare(&sql)?;
                let tables = stmt
                    .query_map([], |row| {
                        let kind: String = row.get(1)?;
                        Ok(TableInfo {
                            name: row.get(0)?,
                            kind: if kind == "view" {
                                TableKind::View
                            } else {
                                TableKind::Table
                            },
                        })
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(tables)
            })
            .await
    }

    /// テーブルの列とインデックスを PRAGMA から読む。
    ///
    /// 引数: `database` はスキーマ名、`table` はテーブル名。
    /// 戻り値: テーブルの構造。
    pub async fn table_detail(&self, database: &str, table: &str) -> AppResult<TableDetail> {
        let database = database.to_owned();
        let table = table.to_owned();
        self.meta
            .call(move |conn| read_table_detail(conn, &database, &table))
            .await
    }

    /// テーブルと関連するインデックス・トリガーの CREATE 文を返す。
    ///
    /// 引数: `database` はスキーマ名、`table` はテーブル名。
    /// 戻り値: CREATE 文（複数ある場合は `;` 区切り）。
    pub async fn ddl(&self, database: &str, table: &str) -> AppResult<String> {
        let ddl = self.ddl_parts(database, table).await?;
        Ok(std::iter::once(ddl.head)
            .chain(ddl.tail)
            .collect::<Vec<_>>()
            .join(";\n\n"))
    }

    /// エクスポート用に、テーブル・ビュー本体の CREATE 文と、データの後に書くインデックス・トリガーの CREATE 文を分けて返す。
    ///
    /// 引数: `database` はスキーマ名、`table` はテーブル名。
    /// 戻り値: CREATE 文。
    pub async fn ddl_parts(&self, database: &str, table: &str) -> AppResult<TableDdl> {
        let database = database.to_owned();
        let table = table.to_owned();
        self.meta
            .call(move |conn| read_ddl_parts(conn, &database, &table))
            .await
    }

    /// SQL 補完用にテーブル名と列名の対応を返す。
    ///
    /// 引数: `database` はスキーマ名。
    /// 戻り値: テーブル名から列名の一覧への対応。
    pub async fn completion(&self, database: &str) -> AppResult<BTreeMap<String, Vec<String>>> {
        let sql = format!(
            "SELECT m.name, p.name FROM {}.sqlite_master AS m JOIN pragma_table_info(m.name, ?1) AS p \
             WHERE m.type IN ('table','view') AND m.name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY m.name, p.cid",
            quote_ident(Dialect::Sqlite, database)
        );
        let database = database.to_owned();
        self.meta
            .call(move |conn| {
                let mut stmt = conn.prepare(&sql)?;
                let mut rows = stmt.query([&database])?;
                let mut map: BTreeMap<String, Vec<String>> = BTreeMap::new();
                while let Some(row) = rows.next()? {
                    map.entry(row.get(0)?).or_default().push(row.get(1)?);
                }
                Ok(map)
            })
            .await
    }

    /// メタデータ用の接続で SELECT を実行し、上限まで返す。
    ///
    /// 引数: `sql` は SELECT 文、`limit` は取得上限。
    /// 戻り値: 結果セット。
    pub async fn fetch(&self, sql: String, limit: usize) -> AppResult<ResultSet> {
        self.meta
            .call(move |conn| {
                let mut stmt = conn.prepare(&sql)?;
                read_rows(&mut stmt, limit)
            })
            .await
    }

    /// 編集の文をトランザクションで実行する。各文がちょうど 1 行に作用しなければ全体を取り消す。
    ///
    /// 引数: `statements` は実行する文。
    /// 戻り値: 作用した行数の合計。
    pub async fn apply(&self, statements: Vec<PlannedStatement>) -> AppResult<u64> {
        self.meta
            .call(move |conn| {
                let tx = conn.transaction()?;
                let mut total = 0u64;
                for (index, statement) in statements.iter().enumerate() {
                    let params = rusqlite::params_from_iter(statement.params.iter().map(param_value));
                    let changed = tx.execute(&statement.sql, params).map_err(|err| {
                        AppError::db(format!(
                            "{} 件目の変更でエラーになったため、すべて取り消しました: {}",
                            index + 1,
                            AppError::from(err).message
                        ))
                    })?;
                    if changed != 1 {
                        return Err(AppError::db(format!(
                            "{} 件目の変更の対象が {changed} 行でした（1 行のはず）。ほかで変更された可能性があるため、すべて取り消しました",
                            index + 1
                        )));
                    }
                    total += 1;
                }
                tx.commit()?;
                Ok(total)
            })
            .await
    }

    /// エディタ用の接続で SQL を実行し、結果をすべて書き出す。画面の結果と同じ接続（TEMP テーブルや ATTACH を含む）で
    /// 実行し、画面の「中止」で止められる。結果を返さない SQL と、データを書き換える SQL は実行せずにエラーにする。
    ///
    /// 引数: `sql` は SELECT 文、`sink` は書き出し役。
    /// 戻り値: 書いた行数。
    pub async fn export(&self, sql: String, mut sink: Box<dyn RowSink>) -> AppResult<u64> {
        self.main
            .call(move |conn| {
                stream_statement(conn, &sql, sink.as_mut())?;
                sink.finish()
            })
            .await
    }

    /// DB（スキーマ）全体（指定したテーブル・ビュー）を書き出す。エディタ用の接続で実行し、トランザクション中でなければ
    /// 読み取りのトランザクションを張って同じ時点のデータを書く（終わったら取り消す）。
    ///
    /// 引数: `plan` は対象と生成列の扱い、`sink` は書き出し役、`control` は中止の合図、`progress` は進み具合の通知先。
    /// 戻り値: 書いた行数の合計。
    pub async fn dump(
        &self,
        plan: DumpPlan,
        mut sink: Box<dyn DumpSink>,
        control: Arc<DumpControl>,
        progress: ProgressFn,
    ) -> AppResult<u64> {
        self.main
            .call(move |conn| {
                control.set_active(true);
                let began = conn.is_autocommit();
                let outcome = if began {
                    conn.execute_batch("BEGIN").map_err(AppError::from)
                } else {
                    Ok(())
                }
                .and_then(|()| dump_objects(conn, &plan, sink.as_mut(), &control, &progress));
                if began
                    && !conn.is_autocommit()
                    && let Err(err) = conn.execute_batch("ROLLBACK")
                {
                    tracing::warn!("書き出し用の読み取りトランザクションを閉じられません: {err}");
                }
                control.set_active(false);
                outcome?;
                sink.finish()
            })
            .await
    }

    /// 接続を閉じる。エディタ用の接続で実行中の処理は中断する。メタデータ用の接続は実行中の処理を終えてから閉じる。
    pub fn close(self) {
        self.interrupt.interrupt();
    }
}

/// 文の並びを順に実行する。1 つの文字列に複数の文があっても順に実行する。
///
/// 引数: `conn` は接続、`statements` は SQL の並び、`row_limit` は取得上限。
/// 戻り値: 文ごとの結果。
fn run_statements(
    conn: &Connection,
    statements: &[String],
    row_limit: usize,
) -> Vec<StatementResult> {
    let mut results = Vec::with_capacity(statements.len());
    for (index, sql) in statements.iter().enumerate() {
        let started = Instant::now();
        match run_one(conn, sql, row_limit) {
            Ok(outputs) => results.push(StatementResult {
                index,
                outputs: outputs.into_iter().map(Into::into).collect(),
                error: None,
                elapsed_ms: elapsed_ms(started),
            }),
            Err(error) => {
                results.push(StatementResult {
                    index,
                    outputs: Vec::new(),
                    error: Some(error),
                    elapsed_ms: elapsed_ms(started),
                });
                break;
            }
        }
    }
    results
}

/// 1 つの文字列に含まれる文を順に実行する。
///
/// 引数: `conn` は接続、`sql` は SQL、`row_limit` は取得上限。
/// 戻り値: 結果の並び。
fn run_one(conn: &Connection, sql: &str, row_limit: usize) -> AppResult<Vec<QueryOutput>> {
    let mut batch = Batch::new(conn, sql);
    let mut outputs = Vec::new();
    while let Some(mut stmt) = batch.next()? {
        if stmt.column_count() > 0 {
            outputs.push(QueryOutput::Rows(read_rows(&mut stmt, row_limit)?));
        } else {
            let before = conn.total_changes();
            stmt.raw_execute()?;
            let changed = if conn.total_changes() == before {
                0
            } else {
                conn.changes()
            };
            let is_insert = stmt
                .expanded_sql()
                .map(|text| {
                    let head = text.trim_start().to_ascii_lowercase();
                    head.starts_with("insert") || head.starts_with("replace")
                })
                .unwrap_or(false);
            outputs.push(QueryOutput::Affected {
                affected_rows: changed,
                last_insert_id: (is_insert && changed > 0)
                    .then(|| u64::try_from(conn.last_insert_rowid()).ok())
                    .flatten(),
                info: String::new(),
            });
        }
    }
    Ok(outputs)
}

/// 文の列情報を作る。型は宣言された型名から判断する。列の出どころ（DB・テーブル・元の列名）も付ける。
/// SQLite はテーブルの別名を返さないので、別名にはテーブル名を入れる。式の列には出どころを付けない。
///
/// 引数: `stmt` は準備済みの文。
/// 戻り値: 列の情報。
fn statement_columns(stmt: &Statement<'_>) -> Vec<ColumnMeta> {
    stmt.columns()
        .zip(stmt.columns_with_metadata())
        .map(|(column, metadata)| {
            let declared = column.decl_type().unwrap_or("").to_owned();
            let origin = match (
                metadata.database_name(),
                metadata.table_name(),
                metadata.origin_name(),
            ) {
                (Some(database), Some(table), Some(name)) => Some(ColumnOrigin {
                    database: database.to_owned(),
                    table: table.to_owned(),
                    table_alias: table.to_owned(),
                    column: name.to_owned(),
                }),
                _ => None,
            };
            ColumnMeta {
                name: column.name().to_owned(),
                numeric: !declared.is_empty()
                    && column_kind(Dialect::Sqlite, &declared) != ColumnKind::Other,
                binary: declared.to_ascii_lowercase().contains("blob"),
                type_name: declared,
                origin,
            }
        })
        .collect()
}

/// 文を実行し、行を上限まで読む。
///
/// 引数: `stmt` は準備済みの文、`limit` は取得上限。
/// 戻り値: 結果セット（上限を超えたら `truncated`）。
fn read_rows(stmt: &mut Statement<'_>, limit: usize) -> AppResult<ResultSet> {
    let columns = statement_columns(stmt);
    let column_count = columns.len();
    let mut rows = Vec::new();
    let mut truncated = false;
    let mut cursor = stmt.raw_query();
    while let Some(row) = cursor.next()? {
        if rows.len() >= limit {
            truncated = true;
            break;
        }
        let cells = (0..column_count)
            .map(|index| row.get_ref(index).map(convert_value))
            .collect::<Result<Vec<_>, _>>()?;
        rows.push(cells);
    }
    Ok(ResultSet {
        columns,
        rows,
        truncated,
    })
}

/// SQLite の値をアプリ内部の値に変換する。
///
/// 引数: `value` は SQLite の値。
/// 戻り値: 変換した値。
fn convert_value(value: ValueRef<'_>) -> RawCell {
    match value {
        ValueRef::Null => RawCell::Null,
        ValueRef::Integer(v) => RawCell::Text(v.to_string()),
        ValueRef::Real(v) => RawCell::Text(format_real(v)),
        ValueRef::Text(bytes) => RawCell::from_text_bytes(bytes.to_vec()),
        ValueRef::Blob(bytes) => RawCell::Binary(bytes.to_vec()),
    }
}

/// 実数を表示用の文字列にする。整数値でも `1.0` のように小数点を付けて整数と区別する。
///
/// 引数: `value` は実数。
/// 戻り値: 文字列。
fn format_real(value: f64) -> String {
    if value.is_finite() && value.fract() == 0.0 && value.abs() < MAX_EXACT_INTEGER_FLOAT {
        format!("{value:.1}")
    } else {
        value.to_string()
    }
}

/// 編集用のバインド値を SQLite の値にする。
///
/// 引数: `param` はバインド値。
/// 戻り値: SQLite の値。
fn param_value(param: &Param) -> SqlValue {
    match param {
        Param::Null => SqlValue::Null,
        Param::Text(text) => SqlValue::Text(text.clone()),
        Param::Int(value) => SqlValue::Integer(*value),
        Param::UInt(value) => match i64::try_from(*value) {
            Ok(value) => SqlValue::Integer(value),
            Err(_) => SqlValue::Text(value.to_string()),
        },
    }
}

/// テーブル・ビュー本体の CREATE 文と、データの後に書くインデックス・トリガーの CREATE 文を分けて読む。
///
/// 引数: `conn` は接続、`database` はスキーマ名、`table` はテーブル名。
/// 戻り値: CREATE 文。
fn read_ddl_parts(conn: &Connection, database: &str, table: &str) -> AppResult<TableDdl> {
    let sql = format!(
        "SELECT type IN ('table','view'), sql FROM {}.sqlite_master WHERE tbl_name = ?1 AND sql IS NOT NULL ORDER BY type IN ('table','view') DESC, name",
        quote_ident(Dialect::Sqlite, database)
    );
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query([table])?;
    let mut ddl = TableDdl::default();
    while let Some(row) = rows.next()? {
        let is_body: bool = row.get(0)?;
        let text: String = row.get(1)?;
        if is_body && ddl.head.is_empty() {
            ddl.head = text;
        } else {
            ddl.tail.push(text);
        }
    }
    if ddl.head.is_empty() {
        return Err(AppError::not_found(format!(
            "テーブル {table} が見つかりません"
        )));
    }
    Ok(ddl)
}

/// SQL を実行し、結果の全行を書き出し役へ流す。結果を返さない SQL と、データを書き換える SQL は実行せずにエラーにする。
///
/// 引数: `conn` は接続、`sql` は SELECT 文、`writer` は書き出し役。
/// 戻り値: 成功時は `()`。
fn stream_statement(conn: &Connection, sql: &str, writer: &mut dyn RowWriter) -> AppResult<()> {
    let mut stmt = conn.prepare(sql)?;
    if stmt.column_count() == 0 {
        return Err(AppError::invalid(
            "結果を返さない SQL はエクスポートできません",
        ));
    }
    if !stmt.readonly() {
        return Err(AppError::invalid(
            "エクスポートできるのは SELECT などの読み取りの SQL だけです",
        ));
    }
    writer.begin(&statement_columns(&stmt))?;
    let column_count = stmt.column_count();
    let mut rows = stmt.raw_query();
    while let Some(row) = rows.next()? {
        let cells = (0..column_count)
            .map(|index| row.get_ref(index).map(convert_value))
            .collect::<Result<Vec<_>, _>>()?;
        writer.row(&cells)?;
    }
    Ok(())
}

/// 対象のテーブル・ビューを順に書き出す。テーブルの列は PRAGMA から読み、生成列の扱いを決める。
///
/// 引数: `conn` は接続、`plan` は対象、`sink` は書き出し役、`control` は中止の合図、`progress` は進み具合の通知先。
/// 戻り値: 成功時は `()`。
fn dump_objects(
    conn: &Connection,
    plan: &DumpPlan,
    sink: &mut dyn DumpSink,
    control: &DumpControl,
    progress: &ProgressFn,
) -> AppResult<()> {
    let mut views = Vec::new();
    for (index, object) in plan.objects.iter().enumerate() {
        control.check()?;
        progress(index, &object.name);
        let target = qualified(Dialect::Sqlite, &plan.database, &object.name);
        match object.kind {
            TableKind::Table => {
                let ddl = if sink.wants_ddl() {
                    Some(read_ddl_parts(conn, &plan.database, &object.name)?)
                } else {
                    None
                };
                let columns: Vec<(String, bool)> =
                    read_table_detail(conn, &plan.database, &object.name)?
                        .columns
                        .into_iter()
                        .map(|column| (column.name, column.generated))
                        .collect();
                let select_list = select_columns(
                    Dialect::Sqlite,
                    &object.name,
                    &columns,
                    plan.exclude_generated,
                )?;
                sink.begin_object(object, ddl.as_ref())?;
                stream_statement(
                    conn,
                    &format!("SELECT {select_list} FROM {target}"),
                    &mut Cancellable::new(&mut *sink, control),
                )?;
                sink.end_object()?;
            }
            TableKind::View => {
                if sink.wants_view_rows() {
                    sink.begin_object(object, None)?;
                    stream_statement(
                        conn,
                        &format!("SELECT * FROM {target}"),
                        &mut Cancellable::new(&mut *sink, control),
                    )?;
                    sink.end_object()?;
                }
                if sink.wants_ddl() {
                    views.push((
                        object.name.clone(),
                        read_ddl_parts(conn, &plan.database, &object.name)?,
                    ));
                }
            }
        }
    }
    for (name, ddl) in ordered_views(Dialect::Sqlite, views) {
        sink.view_definition(&name, &ddl)?;
    }
    Ok(())
}

/// テーブルの列・インデックス・主キーを読む。`INTEGER PRIMARY KEY` はインデックス一覧に出ないため、列の情報から主キーを作る。
/// 部分インデックスはテーブル全体では一意にならないため、ユニークとして扱わない。
///
/// 引数: `conn` は接続、`database` はスキーマ名、`table` はテーブル名。
/// 戻り値: テーブルの構造。
fn read_table_detail(conn: &Connection, database: &str, table: &str) -> AppResult<TableDetail> {
    let kind_sql = format!(
        "SELECT type FROM {}.sqlite_master WHERE name = ?1 AND type IN ('table','view')",
        quote_ident(Dialect::Sqlite, database)
    );
    let kind: String = conn
        .query_row(&kind_sql, [table], |row| row.get(0))
        .optional()?
        .ok_or_else(|| AppError::not_found(format!("テーブル {table} が見つかりません")))?;
    let kind = if kind == "view" {
        TableKind::View
    } else {
        TableKind::Table
    };

    let mut stmt = conn.prepare(
        "SELECT name, type, \"notnull\", dflt_value, pk, hidden FROM pragma_table_xinfo(?1, ?2) ORDER BY cid",
    )?;
    let raw_columns = stmt
        .query_map([table, database], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)? != 0,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, i64>(4)?,
                row.get::<_, i64>(5)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?
        .into_iter()
        .filter(|column| column.5 != HIDDEN_VIRTUAL_TABLE_COLUMN)
        .collect::<Vec<_>>();
    let mut pk_columns: Vec<(i64, String)> = raw_columns
        .iter()
        .filter(|(_, _, _, _, pk, _)| *pk > 0)
        .map(|(name, _, _, _, pk, _)| (*pk, name.clone()))
        .collect();
    pk_columns.sort();
    let rowid_alias = pk_columns.len() == 1
        && raw_columns.iter().any(|(name, data_type, _, _, pk, _)| {
            *pk > 0 && name == &pk_columns[0].1 && data_type.eq_ignore_ascii_case("INTEGER")
        });
    let columns: Vec<ColumnInfo> = raw_columns
        .into_iter()
        .map(
            |(name, data_type, not_null, default_value, pk, hidden)| ColumnInfo {
                auto_increment: rowid_alias && pk > 0,
                generated: HIDDEN_GENERATED_COLUMNS.contains(&hidden),
                nullable: !not_null && !(rowid_alias && pk > 0),
                primary_key: pk > 0,
                name,
                data_type,
                default_value,
                comment: None,
            },
        )
        .collect();

    let mut indexes = Vec::new();
    if !pk_columns.is_empty() {
        indexes.push(IndexInfo {
            name: "PRIMARY".to_owned(),
            unique: true,
            primary: true,
            columns: pk_columns.into_iter().map(|(_, name)| name).collect(),
        });
    }
    let mut list = conn.prepare(
        "SELECT name, \"unique\", origin, partial FROM pragma_index_list(?1, ?2) ORDER BY name",
    )?;
    let index_rows = list
        .query_map([table, database], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)? != 0 && row.get::<_, i64>(3)? == 0,
                row.get::<_, String>(2)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut info = conn.prepare("SELECT name FROM pragma_index_info(?1, ?2) ORDER BY seqno")?;
    for (name, unique, origin) in index_rows {
        if origin == "pk" {
            continue;
        }
        let index_columns = info
            .query_map([name.as_str(), database], |row| {
                row.get::<_, Option<String>>(0)
            })?
            .collect::<Result<Vec<_>, _>>()?;
        indexes.push(IndexInfo {
            name,
            unique,
            primary: false,
            columns: index_columns
                .into_iter()
                .map(|column| column.unwrap_or_else(|| EXPRESSION_KEY_PART.to_owned()))
                .collect(),
        });
    }
    let key_columns = pick_key_columns(kind, &columns, &indexes);
    Ok(TableDetail {
        kind,
        columns,
        indexes,
        key_columns,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::edit::{ChangeSet, FieldValue, RowChange, plan_changes};
    use std::collections::HashMap;

    /// テスト用の SQLite ファイルを作る。
    ///
    /// 引数: `dir` は作業ディレクトリ。
    /// 戻り値: ファイルのパス。
    fn create_db(dir: &Path) -> String {
        let path = dir.join("test.db");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, price REAL, data BLOB);
             CREATE UNIQUE INDEX idx_items_name ON items(name);
             CREATE TABLE logs (msg TEXT);
             CREATE VIEW cheap AS SELECT * FROM items WHERE price < 10;
             INSERT INTO items (name, price, data) VALUES ('apple', 1.0, x'0102'), ('pear', 2.5, NULL), ('melon', 30, NULL);",
        )
        .unwrap();
        path.display().to_string()
    }

    /// スキーマの取得・実行・上限・編集・エクスポートを一通り確かめる。
    #[tokio::test]
    async fn end_to_end() {
        let dir = tempfile::tempdir().unwrap();
        let db = SqliteDb::open(create_db(dir.path())).await.unwrap();

        assert_eq!(db.databases().await.unwrap(), vec!["main"]);
        let tables = db.tables("main").await.unwrap();
        let names: Vec<_> = tables.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(names, vec!["cheap", "items", "logs"]);
        assert_eq!(tables[0].kind, TableKind::View);

        let detail = db.table_detail("main", "items").await.unwrap();
        assert_eq!(detail.key_columns, vec!["id"]);
        assert!(detail.columns[0].auto_increment);
        assert!(
            detail
                .indexes
                .iter()
                .any(|i| i.name == "idx_items_name" && i.unique)
        );
        assert!(
            db.table_detail("main", "logs")
                .await
                .unwrap()
                .key_columns
                .is_empty()
        );
        assert!(db.table_detail("main", "missing").await.is_err());
        assert!(
            db.ddl("main", "items")
                .await
                .unwrap()
                .contains("CREATE TABLE items")
        );
        assert_eq!(
            db.completion("main").await.unwrap()["items"],
            vec!["id", "name", "price", "data"]
        );

        let results = db
            .execute(
                vec![
                    "SELECT id, name, price, data FROM items ORDER BY id".into(),
                    "UPDATE items SET price = price + 1 WHERE price < 10".into(),
                    "INSERT INTO logs VALUES ('x'); SELECT count(*) AS n FROM logs".into(),
                ],
                2,
            )
            .await;
        assert_eq!(results.len(), 3);
        match &results[0].outputs[0] {
            super::super::StatementOutput::Rows {
                rows,
                truncated,
                columns,
            } => {
                assert_eq!(rows.len(), 2);
                assert!(truncated);
                assert!(columns[2].numeric);
                assert_eq!(
                    serde_json::to_value(&rows[0]).unwrap(),
                    serde_json::json!(["1", "apple", "1.0", {"kind": "binary", "hex": "0102", "length": 2}])
                );
            }
            other => panic!("unexpected: {other:?}"),
        }
        match &results[1].outputs[0] {
            super::super::StatementOutput::Affected { affected_rows, .. } => {
                assert_eq!(*affected_rows, 2)
            }
            other => panic!("unexpected: {other:?}"),
        }
        assert_eq!(results[2].outputs.len(), 2);

        let failed = db
            .execute(vec!["SELECT * FROM nope".into(), "SELECT 1".into()], 10)
            .await;
        assert_eq!(failed.len(), 1);
        assert!(failed[0].error.is_some());

        let columns: HashMap<String, ColumnKind> = detail
            .columns
            .iter()
            .map(|c| (c.name.clone(), column_kind(Dialect::Sqlite, &c.data_type)))
            .collect();
        let change_set = ChangeSet {
            database: "main".into(),
            table: "items".into(),
            key_columns: vec!["id".into()],
            changes: vec![
                RowChange::Update {
                    key: vec![Some("1".into())],
                    values: vec![FieldValue {
                        column: "name".into(),
                        value: Some("green apple".into()),
                    }],
                },
                RowChange::Delete {
                    key: vec![Some("999".into())],
                },
            ],
        };
        let planned = plan_changes(Dialect::Sqlite, &change_set, &columns).unwrap();
        assert!(db.apply(planned).await.is_err());
        let rows = db
            .fetch("SELECT name FROM items WHERE id = 1".into(), 10)
            .await
            .unwrap();
        assert_eq!(rows.rows[0][0], RawCell::Text("apple".into()));

        let ok_set = ChangeSet {
            changes: vec![change_set.changes[0].clone()],
            ..change_set
        };
        assert_eq!(
            db.apply(plan_changes(Dialect::Sqlite, &ok_set, &columns).unwrap())
                .await
                .unwrap(),
            1
        );
        let rows = db
            .fetch("SELECT name FROM items WHERE id = 1".into(), 10)
            .await
            .unwrap();
        assert_eq!(rows.rows[0][0], RawCell::Text("green apple".into()));

        let out = dir.path().join("out.csv");
        let options = crate::db::export::ExportOptions {
            format: crate::db::export::ExportFormat::Csv,
            path: out.display().to_string(),
            table_name: None,
            include_ddl: false,
            exclude_generated: None,
        };
        let sink =
            crate::db::export::create_sink(&options, Dialect::Sqlite, "items", None).unwrap();
        assert_eq!(
            db.export("SELECT id, name FROM items ORDER BY id".into(), sink)
                .await
                .unwrap(),
            3
        );
        let csv = std::fs::read_to_string(&out).unwrap();
        assert!(csv.contains("1,green apple"));
        let sink =
            crate::db::export::create_sink(&options, Dialect::Sqlite, "items", None).unwrap();
        assert!(db.export("DELETE FROM items".into(), sink).await.is_err());
        assert_eq!(
            db.fetch("SELECT count(*) FROM items".into(), 1)
                .await
                .unwrap()
                .rows[0][0],
            RawCell::Text("3".into())
        );
        db.close();
    }

    /// 存在しないファイルは開かず、作りもしないことを確かめる。
    #[tokio::test]
    async fn missing_file_is_not_created() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("none.db");
        assert!(SqliteDb::open(path.display().to_string()).await.is_err());
        assert!(!path.exists());
    }

    /// 生成列を判定し、仮想テーブルの隠し列は列に含めないことを確かめる。
    #[tokio::test]
    async fn detects_generated_columns() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("generated.db");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE prices (id INTEGER PRIMARY KEY, net INTEGER, gross INTEGER GENERATED ALWAYS AS (net * 2) VIRTUAL);",
        )
        .unwrap();
        drop(conn);
        let db = SqliteDb::open(path.display().to_string()).await.unwrap();
        let detail = db.table_detail("main", "prices").await.unwrap();
        let generated: Vec<_> = detail
            .columns
            .iter()
            .map(|c| (c.name.as_str(), c.generated))
            .collect();
        assert_eq!(
            generated,
            vec![("id", false), ("net", false), ("gross", true)]
        );
        db.close();
    }

    /// テーブルデータ画面の 1 ページ分に、自動採番の列と生成列の名前が付くことを確かめる。
    #[tokio::test]
    async fn table_rows_lists_auto_increment_and_generated_columns() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rows.db");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE prices (id INTEGER PRIMARY KEY, net INTEGER, gross INTEGER GENERATED ALWAYS AS (net * 2) VIRTUAL);
             INSERT INTO prices (net) VALUES (10);",
        )
        .unwrap();
        drop(conn);
        let db = crate::db::DbConnection::Sqlite(
            SqliteDb::open(path.display().to_string()).await.unwrap(),
        );
        let rows = db
            .table_rows(&crate::db::TableRowsRequest {
                database: "main".into(),
                table: "prices".into(),
                filter: None,
                order_by: None,
                descending: false,
                limit: 10,
                offset: 0,
            })
            .await
            .unwrap();
        assert_eq!(rows.auto_increment_columns, vec!["id"]);
        assert_eq!(rows.generated_columns, vec!["gross"]);
        db.close().await;
    }

    /// 結果の列に出どころ（DB・テーブル・元の列名）が付き、式の列には付かないことを確かめる。
    #[tokio::test]
    async fn reports_column_origins() {
        let dir = tempfile::tempdir().unwrap();
        let db = SqliteDb::open(create_db(dir.path())).await.unwrap();
        let results = db
            .execute(
                vec!["SELECT id, name AS n, price * 2 AS doubled FROM items AS i".into()],
                10,
            )
            .await;
        let origin = |column: &str| {
            Some(ColumnOrigin {
                database: "main".into(),
                table: "items".into(),
                table_alias: "items".into(),
                column: column.into(),
            })
        };
        match &results[0].outputs[0] {
            super::super::StatementOutput::Rows { columns, .. } => {
                assert_eq!(columns[0].origin, origin("id"));
                assert_eq!(columns[1].name, "n");
                assert_eq!(columns[1].origin, origin("name"));
                assert_eq!(columns[2].origin, None);
            }
            other => panic!("unexpected: {other:?}"),
        }
        db.close();
    }

    /// 主キーのないテーブルを、選んだ列（NULL を含む）で 1 行だけ更新でき、2 行に当たる変更はすべて取り消すことを確かめる。
    #[tokio::test]
    async fn edits_keyless_table_with_chosen_columns() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("keyless.db");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE history (order_id INTEGER, version INTEGER, branch INTEGER, memo TEXT);
             CREATE INDEX idx_history ON history(order_id, version, branch);
             INSERT INTO history VALUES (19, 1, NULL, 'a'), (19, 2, NULL, 'b'), (19, 2, NULL, 'c');",
        )
        .unwrap();
        drop(conn);
        let db = SqliteDb::open(path.display().to_string()).await.unwrap();
        let detail = db.table_detail("main", "history").await.unwrap();
        assert!(detail.key_columns.is_empty());
        let columns: HashMap<String, ColumnKind> = detail
            .columns
            .iter()
            .map(|c| (c.name.clone(), column_kind(Dialect::Sqlite, &c.data_type)))
            .collect();
        let update = |version: &str, memo: &str| ChangeSet {
            database: "main".into(),
            table: "history".into(),
            key_columns: vec!["order_id".into(), "version".into(), "branch".into()],
            changes: vec![RowChange::Update {
                key: vec![Some("19".into()), Some(version.into()), None],
                values: vec![FieldValue {
                    column: "memo".into(),
                    value: Some(memo.into()),
                }],
            }],
        };

        let planned = plan_changes(Dialect::Sqlite, &update("1", "A"), &columns).unwrap();
        assert!(planned[0].preview.contains("\"branch\" IS NULL"));
        assert_eq!(db.apply(planned).await.unwrap(), 1);
        let ambiguous = plan_changes(Dialect::Sqlite, &update("2", "B"), &columns).unwrap();
        assert!(db.apply(ambiguous).await.is_err());

        let memos = db
            .fetch("SELECT memo FROM history ORDER BY rowid".into(), 10)
            .await
            .unwrap();
        assert_eq!(
            memos.rows,
            vec![
                vec![RawCell::Text("A".into())],
                vec![RawCell::Text("b".into())],
                vec![RawCell::Text("c".into())],
            ]
        );
        db.close();
    }

    /// 実数の表示形式を確かめる。
    #[test]
    fn formats_reals() {
        assert_eq!(format_real(1.0), "1.0");
        assert_eq!(format_real(2.5), "2.5");
        assert_eq!(format_real(1e20), "100000000000000000000");
    }

    /// 部分・式インデックスをキーにしないこと、更新系の SQL をエクスポートしないこと、
    /// DDL の影響行数を 0 にすること、DDL を本体と後半に分けることを確かめる。
    #[tokio::test]
    async fn keys_exports_and_changes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("keys.db");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE accounts (email TEXT NOT NULL, tenant TEXT NOT NULL, deleted INTEGER);
             CREATE UNIQUE INDEX uk_active ON accounts(email) WHERE deleted IS NULL;
             CREATE UNIQUE INDEX uk_lower ON accounts(lower(email), tenant);
             CREATE TRIGGER trg AFTER INSERT ON accounts BEGIN SELECT 1; END;
             INSERT INTO accounts VALUES ('a@example.com', 't1', NULL), ('b@example.com', 't1', NULL);",
        )
        .unwrap();
        drop(conn);
        let db = SqliteDb::open(path.display().to_string()).await.unwrap();

        let detail = db.table_detail("main", "accounts").await.unwrap();
        assert!(detail.key_columns.is_empty());
        assert!(
            detail
                .indexes
                .iter()
                .any(|i| i.name == "uk_lower" && i.columns[0] == EXPRESSION_KEY_PART)
        );

        let results = db
            .execute(
                vec![
                    "UPDATE accounts SET tenant = 't2'".into(),
                    "CREATE INDEX idx_tenant ON accounts(tenant)".into(),
                ],
                10,
            )
            .await;
        let affected: Vec<u64> = results
            .iter()
            .map(|r| match &r.outputs[0] {
                super::super::StatementOutput::Affected { affected_rows, .. } => *affected_rows,
                other => panic!("unexpected: {other:?}"),
            })
            .collect();
        assert_eq!(affected, vec![2, 0]);

        let out = dir.path().join("out.csv");
        let options = crate::db::export::ExportOptions {
            format: crate::db::export::ExportFormat::Csv,
            path: out.display().to_string(),
            table_name: None,
            include_ddl: false,
            exclude_generated: None,
        };
        let sink =
            crate::db::export::create_sink(&options, Dialect::Sqlite, "accounts", None).unwrap();
        assert!(
            db.export(
                "INSERT INTO accounts VALUES ('c@example.com', 't3', NULL) RETURNING email".into(),
                sink
            )
            .await
            .is_err()
        );
        assert_eq!(
            db.fetch("SELECT count(*) FROM accounts".into(), 1)
                .await
                .unwrap()
                .rows[0][0],
            RawCell::Text("2".into())
        );

        let ddl = db.ddl_parts("main", "accounts").await.unwrap();
        assert!(ddl.head.starts_with("CREATE TABLE accounts"));
        assert_eq!(ddl.tail.len(), 4);
        db.close();
    }

    /// DB 全体の書き出しを、指定した形式・生成列の扱いで行う。
    ///
    /// 引数: `db` は書き出し元、`path` は保存先、`exclude_generated` は生成列を除くか、`control` は中止の合図。
    /// 戻り値: 書いた行数か、エラー。
    async fn dump_sql(
        db: &SqliteDb,
        path: &Path,
        exclude_generated: bool,
        control: Arc<DumpControl>,
    ) -> AppResult<u64> {
        use crate::db::dump::{DumpObject, DumpOptions, create_dump_sink};
        let options = DumpOptions {
            format: crate::db::export::ExportFormat::Sql,
            path: path.display().to_string(),
            objects: Vec::new(),
            include_ddl: true,
            drop_if_exists: true,
            exclude_generated,
            export_id: "test".into(),
        };
        let sink = create_dump_sink(&options, Dialect::Sqlite, "main").unwrap();
        let object = |name: &str, kind: TableKind| DumpObject {
            name: name.into(),
            kind,
        };
        let plan = DumpPlan {
            database: "main".into(),
            objects: vec![
                object("items", TableKind::Table),
                object("logs", TableKind::Table),
                object("expensive", TableKind::View),
            ],
            exclude_generated,
        };
        let progress: ProgressFn = Arc::new(|_, _| {});
        db.dump(plan, sink, control, progress).await
    }

    /// DB 全体を SQL で書き出して新しい DB に流し込むと、行・生成列・インデックス・トリガー・ビューが元どおりになり、
    /// 生成列を含めた SQL は流し込めないことを確かめる。中止した場合はファイルを作らないことも確かめる。
    #[tokio::test]
    async fn dump_restores_into_new_database() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source.db");
        Connection::open(&source)
            .unwrap()
            .execute_batch(
                "CREATE TABLE items (id INTEGER PRIMARY KEY, price INTEGER, qty INTEGER,
                   total INTEGER GENERATED ALWAYS AS (price * qty) STORED);
                 CREATE TABLE logs (msg TEXT);
                 CREATE INDEX idx_items_price ON items(price);
                 CREATE TRIGGER trg_items AFTER INSERT ON items BEGIN INSERT INTO logs VALUES ('added'); END;
                 CREATE VIEW expensive AS SELECT id FROM items WHERE total > 10;
                 INSERT INTO items (price, qty) VALUES (2, 3), (5, 4);",
            )
            .unwrap();
        let db = SqliteDb::open(source.display().to_string()).await.unwrap();

        let path = dir.path().join("dump.sql");
        let rows = dump_sql(&db, &path, true, Arc::new(DumpControl::default()))
            .await
            .unwrap();
        assert_eq!(rows, 4);
        let restored = Connection::open_in_memory().unwrap();
        restored
            .execute_batch(&std::fs::read_to_string(&path).unwrap())
            .unwrap();
        let count = |sql: &str| -> i64 { restored.query_row(sql, [], |row| row.get(0)).unwrap() };
        assert_eq!(count("SELECT sum(total) FROM items"), 26);
        assert_eq!(count("SELECT count(*) FROM logs"), 2);
        assert_eq!(count("SELECT count(*) FROM expensive"), 1);
        assert_eq!(
            count(
                "SELECT count(*) FROM sqlite_master WHERE name IN ('idx_items_price', 'trg_items')"
            ),
            2
        );

        let with_generated = dir.path().join("with_generated.sql");
        dump_sql(
            &db,
            &with_generated,
            false,
            Arc::new(DumpControl::default()),
        )
        .await
        .unwrap();
        let fresh = Connection::open_in_memory().unwrap();
        assert!(
            fresh
                .execute_batch(&std::fs::read_to_string(&with_generated).unwrap())
                .is_err()
        );

        let cancelled = Arc::new(DumpControl::default());
        cancelled.cancel();
        let path = dir.path().join("cancelled.sql");
        let err = dump_sql(&db, &path, true, cancelled).await.unwrap_err();
        assert_eq!(err.kind, crate::error::ErrorKind::Cancelled);
        assert!(!path.exists());
        db.close();
    }
}
