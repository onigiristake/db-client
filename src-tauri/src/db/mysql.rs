use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use mysql_async::consts::ColumnType;
use mysql_async::prelude::Queryable;
use mysql_async::{
    Column, Conn, IsolationLevel, Opts, OptsBuilder, Params, Pool, PoolConstraints, PoolOpts, Row,
    SslOpts, TxOpts, Value,
};
use tokio::sync::Mutex;

use super::dump::{
    Cancellable, DumpControl, DumpPlan, DumpSink, ProgressFn, ordered_views, select_columns,
    strip_definer,
};
use super::edit::{Param, PlannedStatement};
use super::export::{RowSink, RowWriter};
use super::ident::{Dialect, qualified, quote_ident};
use super::mysqldump::ClientParams;
use super::value::RawCell;
use super::{
    ColumnInfo, ColumnMeta, ColumnOrigin, EXPRESSION_KEY_PART, IndexInfo, QueryOutput, ResultSet,
    StatementResult, TableDdl, TableDetail, TableInfo, TableKind, elapsed_ms, pick_key_columns,
};
use crate::config::model::SslMode;
use crate::error::{AppError, AppResult};

const POOL_MAX: usize = 4;
const BINARY_CHARSET: u16 = 63;
const TCP_KEEPALIVE: Duration = Duration::from_secs(60);
const HOURS_PER_DAY: u64 = 24;

pub struct MysqlConnectParams {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub password: String,
    pub database: Option<String>,
    pub ssl_mode: SslMode,
    pub tls_hostname: Option<String>,
    pub connect_timeout: Duration,
}

const NO_READ_ONLY_CONNECTION: u64 = 0;
const READ_ONLY_STATEMENT: &str = "SET SESSION TRANSACTION READ ONLY";
const READ_WRITE_STATEMENT: &str = "SET SESSION TRANSACTION READ WRITE";

pub struct MysqlDb {
    opts: Opts,
    pool: Pool,
    main: Mutex<Conn>,
    main_id: AtomicU32,
    read_only_connection: AtomicU64,
    server_version: String,
    connect_timeout: Duration,
    ssl_mode: SslMode,
}

/// 接続オプションを組み立てる。トンネル経由で 127.0.0.1 に接続するため、ローカルのソケットへの切り替えは必ず止める。
///
/// 引数: `params` は接続先と認証情報。
/// 戻り値: mysql_async の接続オプション。
fn build_opts(params: &MysqlConnectParams) -> Opts {
    let database = params
        .database
        .clone()
        .filter(|name| !name.trim().is_empty());
    let mut pool_opts = PoolOpts::default();
    if let Some(constraints) = PoolConstraints::new(0, POOL_MAX) {
        pool_opts = pool_opts.with_constraints(constraints);
    }
    let builder = OptsBuilder::default()
        .ip_or_hostname(params.host.clone())
        .tcp_port(params.port)
        .user(Some(params.user.clone()))
        .pass(Some(params.password.clone()))
        .db_name(database)
        .prefer_socket(false)
        .client_found_rows(true)
        .tcp_keepalive(Some(TCP_KEEPALIVE))
        .pool_opts(pool_opts);
    let ssl = match params.ssl_mode {
        SslMode::Disabled => None,
        SslMode::Verify => Some(match &params.tls_hostname {
            Some(name) => SslOpts::default().with_danger_tls_hostname_override(Some(name.clone())),
            None => SslOpts::default(),
        }),
        SslMode::NoVerify => Some(
            SslOpts::default()
                .with_danger_accept_invalid_certs(true)
                .with_danger_skip_domain_validation(true),
        ),
    };
    builder.ssl_opts(ssl).into()
}

impl MysqlDb {
    /// エディタ用の接続を張り、メタデータ用のプールを用意する。
    ///
    /// 引数: `params` は接続先と認証情報。
    /// 戻り値: 接続済みの MySQL/MariaDB。
    pub async fn connect(params: MysqlConnectParams) -> AppResult<Self> {
        let opts = build_opts(&params);
        let mut main = open_conn(&opts, params.connect_timeout).await?;
        let server_version: Option<String> = main.query_first("SELECT VERSION()").await?;
        let main_id = main.id();
        Ok(Self {
            pool: Pool::new(opts.clone()),
            opts,
            main: Mutex::new(main),
            main_id: AtomicU32::new(main_id),
            read_only_connection: AtomicU64::new(NO_READ_ONLY_CONNECTION),
            server_version: server_version.unwrap_or_default(),
            connect_timeout: params.connect_timeout,
            ssl_mode: params.ssl_mode,
        })
    }

    /// mysqldump を同じ相手へ接続させるための接続先・認証情報・SSL の設定を返す。
    /// SSH 経由のときは、接続先はトンネルのローカルポート（127.0.0.1）になる。
    ///
    /// 戻り値: 接続先・ユーザー・パスワード・SSL の設定。
    pub fn client_params(&self) -> ClientParams {
        ClientParams {
            host: self.opts.ip_or_hostname().to_owned(),
            port: self.opts.tcp_port(),
            user: self.opts.user().unwrap_or_default().to_owned(),
            password: self.opts.pass().unwrap_or_default().to_owned(),
            ssl_mode: self.ssl_mode,
        }
    }

    /// サーバのバージョンを返す。
    ///
    /// 戻り値: `SELECT VERSION()` の結果。
    pub fn server_version(&self) -> &str {
        &self.server_version
    }

    /// エディタ用の接続で SQL を順に実行する。接続が切れていたら、次回に備えて張り直す。
    ///
    /// 引数: `statements` は 1 文ずつの SQL、`row_limit` は結果の取得上限。
    /// 戻り値: 文ごとの結果。
    pub async fn execute(&self, statements: &[String], row_limit: usize) -> Vec<StatementResult> {
        let mut conn = self.main.lock().await;
        self.main_id.store(conn.id(), Ordering::SeqCst);
        let mut results = Vec::with_capacity(statements.len());
        for (index, sql) in statements.iter().enumerate() {
            let started = Instant::now();
            match run_query(&mut conn, sql, row_limit).await {
                Ok(outputs) => results.push(StatementResult {
                    index,
                    outputs: outputs.into_iter().map(Into::into).collect(),
                    error: None,
                    elapsed_ms: elapsed_ms(started),
                }),
                Err(err) => {
                    let fatal = err.is_fatal();
                    let mut error = AppError::from(err);
                    if fatal {
                        error = match open_conn(&self.opts, self.connect_timeout).await {
                            Ok(fresh) => {
                                self.main_id.store(fresh.id(), Ordering::SeqCst);
                                *conn = fresh;
                                AppError::db(format!(
                                    "{}\n接続が切れたため張り直しました。USE などのセッションの設定は初期状態に戻っています",
                                    error.message
                                ))
                            }
                            Err(reconnect) => AppError::db(format!(
                                "{}\n接続が切れており、張り直しにも失敗しました: {}",
                                error.message, reconnect.message
                            )),
                        };
                    }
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

    /// エディタ用の接続を、DB の読み取り専用モード（`SET SESSION TRANSACTION READ ONLY`）にする・戻す。
    /// 読み取り専用にした接続を ID で覚えておき、変わるときだけ切り替える（張り直した接続にはかけ直す）。
    /// 接続が切れていたら、`execute` と同じく張り直したことをエラーで知らせる（切り替えは次の実行で行う）。
    ///
    /// 引数: `read_only` は読み取り専用にするか。
    /// 戻り値: 成功時は `()`。切り替えられなければエラー（呼び出し側はクエリを実行しない）。
    pub async fn set_read_only(&self, read_only: bool) -> AppResult<()> {
        let mut conn = self.main.lock().await;
        let applied =
            self.read_only_connection.load(Ordering::SeqCst) == read_only_marker(conn.id());
        if applied == read_only {
            return Ok(());
        }
        let statement = if read_only {
            READ_ONLY_STATEMENT
        } else {
            READ_WRITE_STATEMENT
        };
        if let Err(err) = conn.query_drop(statement).await {
            let fatal = err.is_fatal();
            let error = AppError::from(err);
            if !fatal {
                return Err(error);
            }
            let fresh = open_conn(&self.opts, self.connect_timeout)
                .await
                .map_err(|reconnect| {
                    AppError::db(format!(
                        "{}\n接続が切れており、張り直しにも失敗しました: {}",
                        error.message, reconnect.message
                    ))
                })?;
            self.main_id.store(fresh.id(), Ordering::SeqCst);
            *conn = fresh;
            return Err(AppError::db(format!(
                "{}\n接続が切れたため張り直しました。USE などのセッションの設定は初期状態に戻っています。もう一度実行してください",
                error.message
            )));
        }
        let marker = if read_only {
            read_only_marker(conn.id())
        } else {
            NO_READ_ONLY_CONNECTION
        };
        self.read_only_connection.store(marker, Ordering::SeqCst);
        Ok(())
    }

    /// 別の接続から `KILL QUERY` を送り、エディタ用の接続で実行中のクエリを止める。
    ///
    /// 戻り値: 成功時は `()`。
    pub async fn cancel(&self) -> AppResult<()> {
        kill_query(&self.pool, self.main_id.load(Ordering::SeqCst)).await
    }

    /// エディタ用の接続で選ばれている DB を返す。
    ///
    /// 戻り値: 選ばれていれば DB 名。
    pub async fn current_database(&self) -> AppResult<Option<String>> {
        let mut conn = self.main.lock().await;
        let row: Option<Row> = conn.query_first("SELECT DATABASE()").await?;
        Ok(row.and_then(|row| row_string(&row, 0)))
    }

    /// DB の一覧を返す。
    ///
    /// 戻り値: DB 名の一覧。
    pub async fn databases(&self) -> AppResult<Vec<String>> {
        let mut conn = self.pool.get_conn().await?;
        let rows: Vec<Row> = conn.query("SHOW DATABASES").await?;
        Ok(rows.iter().filter_map(|row| row_string(row, 0)).collect())
    }

    /// テーブルとビューの一覧を返す。
    ///
    /// 引数: `database` は DB 名。
    /// 戻り値: テーブルの一覧。
    pub async fn tables(&self, database: &str) -> AppResult<Vec<TableInfo>> {
        let mut conn = self.pool.get_conn().await?;
        let rows: Vec<Row> = conn
            .exec(
                "SELECT TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME",
                (database,),
            )
            .await?;
        Ok(rows
            .iter()
            .filter_map(|row| {
                let name = row_string(row, 0)?;
                let kind = if row_string(row, 1).unwrap_or_default().contains("VIEW") {
                    TableKind::View
                } else {
                    TableKind::Table
                };
                Some(TableInfo { name, kind })
            })
            .collect())
    }

    /// テーブルの列とインデックスを information_schema から読む。
    ///
    /// 引数: `database` は DB 名、`table` はテーブル名。
    /// 戻り値: テーブルの構造。
    pub async fn table_detail(&self, database: &str, table: &str) -> AppResult<TableDetail> {
        let mut conn = self.pool.get_conn().await?;
        let kind_row: Option<Row> = conn
            .exec_first(
                "SELECT TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?",
                (database, table),
            )
            .await?;
        let Some(kind_row) = kind_row else {
            return Err(AppError::not_found(format!(
                "テーブル {database}.{table} が見つかりません"
            )));
        };
        let kind = if row_string(&kind_row, 0)
            .unwrap_or_default()
            .contains("VIEW")
        {
            TableKind::View
        } else {
            TableKind::Table
        };
        let column_rows: Vec<Row> = conn
            .exec(
                "SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY, EXTRA, COLUMN_COMMENT \
                 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION",
                (database, table),
            )
            .await?;
        let columns: Vec<ColumnInfo> = column_rows
            .iter()
            .filter_map(|row| {
                Some(ColumnInfo {
                    name: row_string(row, 0)?,
                    data_type: row_string(row, 1).unwrap_or_default(),
                    nullable: row_string(row, 2).is_some_and(|v| v.eq_ignore_ascii_case("YES")),
                    default_value: row_string(row, 3),
                    primary_key: row_string(row, 4).is_some_and(|v| v == "PRI"),
                    auto_increment: row_string(row, 5)
                        .is_some_and(|v| v.contains("auto_increment")),
                    generated: row_string(row, 5).is_some_and(|extra| is_generated_extra(&extra)),
                    comment: row_string(row, 6).filter(|v| !v.is_empty()),
                })
            })
            .collect();
        let index_rows: Vec<Row> = conn
            .exec(
                "SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME FROM information_schema.STATISTICS \
                 WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME = 'PRIMARY' DESC, INDEX_NAME, SEQ_IN_INDEX",
                (database, table),
            )
            .await?;
        let mut indexes: Vec<IndexInfo> = Vec::new();
        for row in &index_rows {
            let Some(name) = row_string(row, 0) else {
                continue;
            };
            let column = row_string(row, 2).unwrap_or_else(|| EXPRESSION_KEY_PART.to_owned());
            let unique = row_string(row, 1).is_some_and(|v| v == "0");
            match indexes.last_mut() {
                Some(last) if last.name == name => last.columns.push(column),
                _ => indexes.push(IndexInfo {
                    primary: name == "PRIMARY",
                    name,
                    unique,
                    columns: vec![column],
                }),
            }
        }
        let key_columns = pick_key_columns(kind, &columns, &indexes);
        Ok(TableDetail {
            kind,
            columns,
            indexes,
            key_columns,
        })
    }

    /// `SHOW CREATE TABLE` で CREATE 文を返す。ビューにも使える。
    ///
    /// 引数: `database` は DB 名、`table` はテーブル名。
    /// 戻り値: CREATE 文。
    pub async fn ddl(&self, database: &str, table: &str) -> AppResult<String> {
        let mut conn = self.pool.get_conn().await?;
        show_create(
            &mut conn,
            ShowCreate::Table,
            &qualified(Dialect::Mysql, database, table),
        )
        .await
    }

    /// SQL 補完用にテーブル名と列名の対応を返す。
    ///
    /// 引数: `database` は DB 名。
    /// 戻り値: テーブル名から列名の一覧への対応。
    pub async fn completion(&self, database: &str) -> AppResult<BTreeMap<String, Vec<String>>> {
        let mut conn = self.pool.get_conn().await?;
        let rows: Vec<Row> = conn
            .exec(
                "SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, ORDINAL_POSITION",
                (database,),
            )
            .await?;
        let mut map: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for row in &rows {
            if let (Some(table), Some(column)) = (row_string(row, 0), row_string(row, 1)) {
                map.entry(table).or_default().push(column);
            }
        }
        Ok(map)
    }

    /// プールの接続で SELECT を実行し、最初の結果セットを上限まで返す。
    ///
    /// 引数: `sql` は SELECT 文、`limit` は取得上限。
    /// 戻り値: 結果セット（上限を超えたら `truncated`）。
    pub async fn fetch(&self, sql: &str, limit: usize) -> AppResult<ResultSet> {
        let mut conn = self.pool.get_conn().await?;
        let outputs = run_query(&mut conn, sql, limit).await?;
        outputs
            .into_iter()
            .find_map(|output| match output {
                QueryOutput::Rows(set) => Some(set),
                QueryOutput::Affected { .. } => None,
            })
            .ok_or_else(|| AppError::db("結果を返さない SQL です"))
    }

    /// 編集の文をトランザクションで実行する。各文がちょうど 1 行に作用しなければ全体を取り消す。
    ///
    /// 引数: `statements` は実行する文。
    /// 戻り値: 作用した行数の合計。
    pub async fn apply(&self, statements: &[PlannedStatement]) -> AppResult<u64> {
        let mut conn = self.pool.get_conn().await?;
        let mut tx = conn.start_transaction(TxOpts::default()).await?;
        let mut total = 0u64;
        for (index, statement) in statements.iter().enumerate() {
            let values: Vec<Value> = statement.params.iter().map(param_value).collect();
            let params = if values.is_empty() {
                Params::Empty
            } else {
                Params::Positional(values)
            };
            if let Err(err) = tx.exec_drop(&statement.sql, params).await {
                rollback(tx).await;
                return Err(AppError::db(format!(
                    "{} 件目の変更でエラーになったため、すべて取り消しました: {}",
                    index + 1,
                    AppError::from(err).message
                )));
            }
            let affected = tx.affected_rows();
            if affected != 1 {
                rollback(tx).await;
                return Err(AppError::db(format!(
                    "{} 件目の変更の対象が {affected} 行でした（1 行のはず）。ほかで変更された可能性があるため、すべて取り消しました",
                    index + 1
                )));
            }
            total += affected;
        }
        tx.commit().await?;
        Ok(total)
    }

    /// エディタ用の接続で SQL を実行し、最初の結果セットをすべて書き出す。
    /// 書き込みに失敗したら `KILL QUERY` で残りの受信を止める。実行中は画面の「中止」でも止められる。
    ///
    /// 引数: `sql` は SELECT 文、`sink` は書き出し役。
    /// 戻り値: 書いた行数。
    pub async fn export(&self, sql: &str, mut sink: Box<dyn RowSink>) -> AppResult<u64> {
        let mut conn = self.main.lock().await;
        let conn_id = conn.id();
        self.main_id.store(conn_id, Ordering::SeqCst);
        stream_rows(&mut *conn, conn_id, &self.pool, sql, sink.as_mut()).await?;
        sink.finish()
    }

    /// DB 全体（指定したテーブル・ビュー）を書き出す。エディタの接続には触れず、プールの接続で
    /// 一貫したスナップショットの読み取り専用トランザクションを張り、同じ時点のデータを書く。
    /// 使った接続はプールに戻さず切断する（中止の `KILL QUERY` が遅れて届いても、別の処理に当たらないようにするため）。
    ///
    /// 引数: `plan` は対象と生成列の扱い、`sink` は書き出し役、`control` は中止の合図、`progress` は進み具合の通知先。
    /// 戻り値: 書いた行数の合計。
    pub async fn dump(
        &self,
        plan: &DumpPlan,
        mut sink: Box<dyn DumpSink>,
        control: &DumpControl,
        progress: &ProgressFn,
    ) -> AppResult<u64> {
        let mut conn = self.pool.get_conn().await?;
        let conn_id = conn.id();
        control.set_connection(conn_id);
        control.set_active(true);
        let outcome = async {
            let mut options = TxOpts::default();
            options
                .with_consistent_snapshot(true)
                .with_readonly(true)
                .with_isolation_level(IsolationLevel::RepeatableRead);
            let mut tx = conn.start_transaction(options).await?;
            let result = dump_in_transaction(
                &mut tx,
                conn_id,
                &self.pool,
                plan,
                sink.as_mut(),
                control,
                progress,
            )
            .await;
            rollback(tx).await;
            result
        }
        .await;
        control.set_active(false);
        if let Err(err) = conn.disconnect().await {
            tracing::debug!("書き出しに使った接続を切断できません: {err}");
        }
        outcome?;
        sink.finish()
    }

    /// 指定した接続で実行中のクエリを `KILL QUERY` で止める。
    ///
    /// 引数: `conn_id` は止める接続の ID。
    /// 戻り値: 成功時は `()`。
    pub async fn kill(&self, conn_id: u32) -> AppResult<()> {
        kill_query(&self.pool, conn_id).await
    }

    /// プールの接続で疎通を確かめる。
    ///
    /// 戻り値: 使えれば `()`。
    pub async fn ping(&self) -> AppResult<()> {
        let mut conn = self.pool.get_conn().await?;
        conn.ping().await?;
        Ok(())
    }

    /// エディタ用の接続とプールを閉じる。
    pub async fn close(self) {
        let main = self.main.into_inner();
        if let Err(err) = main.disconnect().await {
            tracing::debug!("MySQL の切断に失敗しました: {err}");
        }
        if let Err(err) = self.pool.disconnect().await {
            tracing::debug!("MySQL のプールを閉じられません: {err}");
        }
    }
}

/// information_schema の EXTRA から、生成列（`STORED GENERATED`・`VIRTUAL GENERATED`）かを判定する。
/// 式の既定値を持つ列の `DEFAULT_GENERATED`（`DEFAULT CURRENT_TIMESTAMP` など）は生成列ではないため、語単位で比べる。
/// MariaDB は要素を `, ` でつなぐ（例: `VIRTUAL GENERATED, INVISIBLE`）ため、空白とカンマで区切る。
///
/// 引数: `extra` は EXTRA の値。
/// 戻り値: 生成列なら `true`。
fn is_generated_extra(extra: &str) -> bool {
    extra
        .split(|c: char| c.is_whitespace() || c == ',')
        .any(|word| word.eq_ignore_ascii_case("GENERATED"))
}

/// 接続タイムアウト付きで新しい接続を張る。
///
/// 引数: `opts` は接続オプション、`timeout` は待ち時間の上限。
/// 戻り値: 接続。
/// 読み取り専用にした接続を覚えておくための値を返す（0 は「どの接続も読み取り専用にしていない」に使う）。
///
/// 引数: `connection_id` は接続 ID。
/// 戻り値: 接続 ID に 1 を足した値。
fn read_only_marker(connection_id: u32) -> u64 {
    u64::from(connection_id) + 1
}

async fn open_conn(opts: &Opts, timeout: Duration) -> AppResult<Conn> {
    match tokio::time::timeout(timeout, Conn::new(opts.clone())).await {
        Ok(result) => Ok(result?),
        Err(_) => Err(AppError::timeout(format!(
            "DB サーバが {} 秒以内に応答しませんでした",
            timeout.as_secs()
        ))),
    }
}

#[derive(Debug, Clone, Copy)]
enum ShowCreate {
    Table,
    View,
}

/// `SHOW CREATE TABLE`・`SHOW CREATE VIEW` で CREATE 文を返す。
///
/// 引数: `conn` は接続、`kind` は対象の種類、`target` は引用済みの名前。
/// 戻り値: CREATE 文。
async fn show_create<Q: Queryable + Send>(
    conn: &mut Q,
    kind: ShowCreate,
    target: &str,
) -> AppResult<String> {
    let keyword = match kind {
        ShowCreate::Table => "TABLE",
        ShowCreate::View => "VIEW",
    };
    let row: Option<Row> = conn
        .query_first(format!("SHOW CREATE {keyword} {target}"))
        .await?;
    row.and_then(|row| row_string(&row, 1))
        .ok_or_else(|| AppError::not_found("CREATE 文を取得できません"))
}

/// SQL を実行し、最初の結果セットをすべて書き出し役へ流す。結果を返さない文はエラーにする。
/// 書き込みに失敗したら `KILL QUERY` で残りの受信を止め、残りを読み捨ててからエラーを返す。
///
/// 引数: `conn` は接続（トランザクションでもよい）、`conn_id` はその接続の ID、`pool` は `KILL QUERY` を送る接続プール、
/// `sql` は SELECT 文、`writer` は書き出し役。
/// 戻り値: 成功時は `()`。
async fn stream_rows<Q: Queryable + Send>(
    conn: &mut Q,
    conn_id: u32,
    pool: &Pool,
    sql: &str,
    writer: &mut dyn RowWriter,
) -> AppResult<()> {
    let mut result = conn.query_iter(sql).await?;
    loop {
        let Some(columns) = result.columns() else {
            result.drop_result().await?;
            return Err(AppError::invalid(
                "結果を返さない SQL はエクスポートできません",
            ));
        };
        if columns.is_empty() {
            if result.is_empty() {
                result.drop_result().await?;
                return Err(AppError::invalid(
                    "結果を返さない SQL はエクスポートできません",
                ));
            }
            result.for_each(|_| {}).await?;
            continue;
        }
        let binary: Vec<bool> = columns.iter().map(is_binary_column).collect();
        writer.begin(&columns.iter().map(column_meta).collect::<Vec<_>>())?;
        let mut write_error: Option<AppError> = None;
        let received = result
            .for_each(|row| {
                if write_error.is_some() {
                    return;
                }
                if let Err(err) = writer.row(&convert_row(row, &binary)) {
                    write_error = Some(err);
                    let pool = pool.clone();
                    tokio::spawn(async move {
                        if let Err(kill_err) = kill_query(&pool, conn_id).await {
                            tracing::warn!("エクスポートの中止に失敗しました: {kill_err}");
                        }
                    });
                }
            })
            .await;
        if let Some(err) = write_error {
            if let Err(drain_err) = result.drop_result().await {
                tracing::debug!("中止したエクスポートの残りを捨てました: {drain_err}");
            }
            return Err(err);
        }
        received?;
        break;
    }
    result.drop_result().await?;
    Ok(())
}

/// トランザクションの中で、対象のテーブル・ビューを順に書き出す。
/// ビュー定義に DB 名が付かないよう既定の DB を切り替え、生成列は 1 回の問い合わせでまとめて調べる。
///
/// 引数: `tx` はトランザクション、`conn_id` はその接続の ID、`pool` は接続プール、`plan` は対象、
/// `sink` は書き出し役、`control` は中止の合図、`progress` は進み具合の通知先。
/// 戻り値: 成功時は `()`。
async fn dump_in_transaction(
    tx: &mut mysql_async::Transaction<'_>,
    conn_id: u32,
    pool: &Pool,
    plan: &DumpPlan,
    sink: &mut dyn DumpSink,
    control: &DumpControl,
    progress: &ProgressFn,
) -> AppResult<()> {
    tx.query_drop(format!(
        "USE {}",
        quote_ident(Dialect::Mysql, &plan.database)
    ))
    .await?;
    let column_rows: Vec<Row> = tx
        .exec(
            "SELECT TABLE_NAME, COLUMN_NAME, EXTRA FROM information_schema.COLUMNS \
             WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, ORDINAL_POSITION",
            (&plan.database,),
        )
        .await?;
    let mut columns: HashMap<String, Vec<(String, bool)>> = HashMap::new();
    for row in &column_rows {
        if let (Some(table), Some(column)) = (row_string(row, 0), row_string(row, 1)) {
            let generated = row_string(row, 2).is_some_and(|extra| is_generated_extra(&extra));
            columns.entry(table).or_default().push((column, generated));
        }
    }

    let mut views = Vec::new();
    for (index, object) in plan.objects.iter().enumerate() {
        control.check()?;
        progress(index, &object.name);
        let target = qualified(Dialect::Mysql, &plan.database, &object.name);
        match object.kind {
            TableKind::Table => {
                let ddl = if sink.wants_ddl() {
                    Some(TableDdl {
                        head: show_create(&mut *tx, ShowCreate::Table, &target).await?,
                        tail: Vec::new(),
                    })
                } else {
                    None
                };
                let select_list = match columns.get(&object.name) {
                    Some(list) => {
                        select_columns(Dialect::Mysql, &object.name, list, plan.exclude_generated)?
                    }
                    None => "*".to_owned(),
                };
                sink.begin_object(object, ddl.as_ref())?;
                let sql = format!("SELECT {select_list} FROM {target}");
                stream_rows(
                    &mut *tx,
                    conn_id,
                    pool,
                    &sql,
                    &mut Cancellable::new(&mut *sink, control),
                )
                .await?;
                sink.end_object()?;
            }
            TableKind::View => {
                if sink.wants_view_rows() {
                    sink.begin_object(object, None)?;
                    let sql = format!("SELECT * FROM {target}");
                    stream_rows(
                        &mut *tx,
                        conn_id,
                        pool,
                        &sql,
                        &mut Cancellable::new(&mut *sink, control),
                    )
                    .await?;
                    sink.end_object()?;
                }
                if sink.wants_ddl() {
                    let head = show_create(&mut *tx, ShowCreate::View, &target).await?;
                    views.push((
                        object.name.clone(),
                        TableDdl {
                            head: strip_definer(&head),
                            tail: Vec::new(),
                        },
                    ));
                }
            }
        }
    }
    for (name, ddl) in ordered_views(Dialect::Mysql, views) {
        sink.view_definition(&name, &ddl)?;
    }
    Ok(())
}

/// プールの接続から `KILL QUERY` を送り、指定した接続で実行中のクエリを止める。
///
/// 引数: `pool` は接続プール、`conn_id` は止める接続の ID。
/// 戻り値: 成功時は `()`。
async fn kill_query(pool: &Pool, conn_id: u32) -> AppResult<()> {
    let mut conn = pool.get_conn().await?;
    conn.query_drop(format!("KILL QUERY {conn_id}")).await?;
    Ok(())
}

/// トランザクションを取り消す。失敗しても接続が切れれば取り消されるため、ログに残すだけにする。
///
/// 引数: `tx` はトランザクション。
async fn rollback(tx: mysql_async::Transaction<'_>) {
    if let Err(err) = tx.rollback().await {
        tracing::warn!("ロールバックに失敗しました: {err}");
    }
}

/// SQL をテキストプロトコルで実行し、すべての結果セットを読む。行は上限まで保持し、残りは読み捨てる。
/// 途中の結果セットで出たサーバのエラーも返す。
///
/// 引数: `conn` は接続、`sql` は SQL、`row_limit` は結果セットごとの取得上限。
/// 戻り値: 結果セットと更新件数の並び。
async fn run_query(
    conn: &mut Conn,
    sql: &str,
    row_limit: usize,
) -> Result<Vec<QueryOutput>, mysql_async::Error> {
    let mut result = conn.query_iter(sql).await?;
    let mut outputs = Vec::new();
    while let Some(columns) = result.columns() {
        if columns.is_empty() {
            outputs.push(QueryOutput::Affected {
                affected_rows: result.affected_rows(),
                last_insert_id: result.last_insert_id().filter(|id| *id > 0),
                info: result.info().into_owned(),
            });
            if result.is_empty() {
                break;
            }
            result.for_each(|_| {}).await?;
            continue;
        }
        let binary: Vec<bool> = columns.iter().map(is_binary_column).collect();
        let metas: Vec<ColumnMeta> = columns.iter().map(column_meta).collect();
        let mut rows = Vec::new();
        let mut truncated = false;
        result
            .for_each(|row| {
                if rows.len() < row_limit {
                    rows.push(convert_row(row, &binary));
                } else {
                    truncated = true;
                }
            })
            .await?;
        outputs.push(QueryOutput::Rows(ResultSet {
            columns: metas,
            rows,
            truncated,
        }));
    }
    result.drop_result().await?;
    Ok(outputs)
}

/// 編集用のバインド値を MySQL の値にする。
///
/// 引数: `param` はバインド値。
/// 戻り値: MySQL の値。
fn param_value(param: &Param) -> Value {
    match param {
        Param::Null => Value::NULL,
        Param::Text(text) => Value::Bytes(text.as_bytes().to_vec()),
        Param::Int(value) => Value::Int(*value),
        Param::UInt(value) => Value::UInt(*value),
    }
}

/// 1 行をアプリ内部の値に変換する。
///
/// 引数: `row` は MySQL の行、`binary` は列ごとのバイナリ判定。
/// 戻り値: 値の並び。
fn convert_row(row: Row, binary: &[bool]) -> Vec<RawCell> {
    row.unwrap_raw()
        .into_iter()
        .enumerate()
        .map(|(index, value)| match value {
            Some(value) => convert_value(value, binary.get(index).copied().unwrap_or(false)),
            None => RawCell::Null,
        })
        .collect()
}

/// MySQL の値をアプリ内部の値に変換する。テキストプロトコルでは NULL 以外はバイト列で届く。
///
/// 引数: `value` は MySQL の値、`binary` はバイナリ列かどうか。
/// 戻り値: 変換した値。
fn convert_value(value: Value, binary: bool) -> RawCell {
    match value {
        Value::NULL => RawCell::Null,
        Value::Bytes(bytes) if binary => RawCell::Binary(bytes),
        Value::Bytes(bytes) => RawCell::from_text_bytes(bytes),
        Value::Int(v) => RawCell::Text(v.to_string()),
        Value::UInt(v) => RawCell::Text(v.to_string()),
        Value::Float(v) => RawCell::Text(v.to_string()),
        Value::Double(v) => RawCell::Text(v.to_string()),
        Value::Date(year, month, day, hour, minute, second, micros) => {
            let mut text = format!("{year:04}-{month:02}-{day:02}");
            if hour != 0 || minute != 0 || second != 0 || micros != 0 {
                text.push_str(&format!(" {hour:02}:{minute:02}:{second:02}"));
                if micros != 0 {
                    text.push_str(&format!(".{micros:06}"));
                }
            }
            RawCell::Text(text)
        }
        Value::Time(negative, days, hours, minutes, seconds, micros) => {
            let total_hours = u64::from(days) * HOURS_PER_DAY + u64::from(hours);
            let sign = if negative { "-" } else { "" };
            let mut text = format!("{sign}{total_hours:02}:{minutes:02}:{seconds:02}");
            if micros != 0 {
                text.push_str(&format!(".{micros:06}"));
            }
            RawCell::Text(text)
        }
    }
}

/// 行の指定列を文字列として読む。メタデータの取得用。
///
/// 引数: `row` は行、`index` は列番号。
/// 戻り値: NULL でなければ文字列。
fn row_string(row: &Row, index: usize) -> Option<String> {
    match convert_value(row.as_ref(index)?.clone(), false) {
        RawCell::Null => None,
        RawCell::Text(text) => Some(text),
        RawCell::Binary(bytes) => Some(String::from_utf8_lossy(&bytes).into_owned()),
    }
}

/// バイナリとして扱う列かどうかを返す。JSON は文字コードがバイナリで届くが文字列として扱う。
///
/// 引数: `column` は列の情報。
/// 戻り値: バイナリなら `true`。
fn is_binary_column(column: &Column) -> bool {
    match column.column_type() {
        ColumnType::MYSQL_TYPE_JSON => false,
        ColumnType::MYSQL_TYPE_BIT | ColumnType::MYSQL_TYPE_GEOMETRY => true,
        ColumnType::MYSQL_TYPE_TINY_BLOB
        | ColumnType::MYSQL_TYPE_MEDIUM_BLOB
        | ColumnType::MYSQL_TYPE_LONG_BLOB
        | ColumnType::MYSQL_TYPE_BLOB
        | ColumnType::MYSQL_TYPE_VAR_STRING
        | ColumnType::MYSQL_TYPE_STRING
        | ColumnType::MYSQL_TYPE_VARCHAR => column.character_set() == BINARY_CHARSET,
        _ => false,
    }
}

/// 結果の列の出どころ（DB・テーブル・テーブルの別名・元の列名）を返す。式の列など、出どころのない列は `None`。
///
/// 引数: `column` は MySQL の列。
/// 戻り値: DB・テーブル・元の列名がそろっていれば出どころ。
fn column_origin(column: &Column) -> Option<ColumnOrigin> {
    let database = column.schema_str();
    let table = column.org_table_str();
    let name = column.org_name_str();
    if database.is_empty() || table.is_empty() || name.is_empty() {
        return None;
    }
    Some(ColumnOrigin {
        database: database.into_owned(),
        table: table.into_owned(),
        table_alias: column.table_str().into_owned(),
        column: name.into_owned(),
    })
}

/// 列の型名と数値かどうかを決めて、列の情報を作る。
///
/// 引数: `column` は MySQL の列。
/// 戻り値: 画面用の列の情報（出どころを含む）。
fn column_meta(column: &Column) -> ColumnMeta {
    let binary = is_binary_column(column);
    let (type_name, numeric) = match column.column_type() {
        ColumnType::MYSQL_TYPE_TINY => ("TINYINT", true),
        ColumnType::MYSQL_TYPE_SHORT => ("SMALLINT", true),
        ColumnType::MYSQL_TYPE_INT24 => ("MEDIUMINT", true),
        ColumnType::MYSQL_TYPE_LONG => ("INT", true),
        ColumnType::MYSQL_TYPE_LONGLONG => ("BIGINT", true),
        ColumnType::MYSQL_TYPE_DECIMAL | ColumnType::MYSQL_TYPE_NEWDECIMAL => ("DECIMAL", true),
        ColumnType::MYSQL_TYPE_FLOAT => ("FLOAT", true),
        ColumnType::MYSQL_TYPE_DOUBLE => ("DOUBLE", true),
        ColumnType::MYSQL_TYPE_YEAR => ("YEAR", true),
        ColumnType::MYSQL_TYPE_BIT => ("BIT", false),
        ColumnType::MYSQL_TYPE_DATE | ColumnType::MYSQL_TYPE_NEWDATE => ("DATE", false),
        ColumnType::MYSQL_TYPE_TIME | ColumnType::MYSQL_TYPE_TIME2 => ("TIME", false),
        ColumnType::MYSQL_TYPE_DATETIME | ColumnType::MYSQL_TYPE_DATETIME2 => ("DATETIME", false),
        ColumnType::MYSQL_TYPE_TIMESTAMP | ColumnType::MYSQL_TYPE_TIMESTAMP2 => {
            ("TIMESTAMP", false)
        }
        ColumnType::MYSQL_TYPE_JSON => ("JSON", false),
        ColumnType::MYSQL_TYPE_ENUM => ("ENUM", false),
        ColumnType::MYSQL_TYPE_SET => ("SET", false),
        ColumnType::MYSQL_TYPE_GEOMETRY => ("GEOMETRY", false),
        ColumnType::MYSQL_TYPE_TINY_BLOB
        | ColumnType::MYSQL_TYPE_MEDIUM_BLOB
        | ColumnType::MYSQL_TYPE_LONG_BLOB
        | ColumnType::MYSQL_TYPE_BLOB => (if binary { "BLOB" } else { "TEXT" }, false),
        ColumnType::MYSQL_TYPE_VAR_STRING | ColumnType::MYSQL_TYPE_VARCHAR => {
            (if binary { "VARBINARY" } else { "VARCHAR" }, false)
        }
        ColumnType::MYSQL_TYPE_STRING => (if binary { "BINARY" } else { "CHAR" }, false),
        ColumnType::MYSQL_TYPE_NULL => ("NULL", false),
        _ => ("UNKNOWN", false),
    };
    ColumnMeta {
        name: column.name_str().into_owned(),
        type_name: type_name.to_owned(),
        numeric,
        binary,
        origin: column_origin(column),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// バイナリ列・文字列列・日付時刻の値の変換を確かめる。
    #[test]
    fn converts_values() {
        assert_eq!(convert_value(Value::NULL, false), RawCell::Null);
        assert_eq!(
            convert_value(Value::Bytes(b"abc".to_vec()), false),
            RawCell::Text("abc".into())
        );
        assert_eq!(
            convert_value(Value::Bytes(vec![0, 1]), true),
            RawCell::Binary(vec![0, 1])
        );
        assert_eq!(
            convert_value(Value::Date(2026, 11, 18, 0, 0, 0, 0), false),
            RawCell::Text("2026-11-18".into())
        );
        assert_eq!(
            convert_value(Value::Date(2026, 1, 2, 3, 4, 5, 6), false),
            RawCell::Text("2026-01-02 03:04:05.000006".into())
        );
        assert_eq!(
            convert_value(Value::Time(true, 1, 2, 3, 4, 0), false),
            RawCell::Text("-26:03:04".into())
        );
    }

    /// 生成列だけを生成列と判定し、式の既定値を持つ列は含めないことを確かめる。
    #[test]
    fn detects_generated_columns() {
        assert!(is_generated_extra("STORED GENERATED"));
        assert!(is_generated_extra("VIRTUAL GENERATED"));
        assert!(is_generated_extra("VIRTUAL GENERATED, INVISIBLE"));
        assert!(is_generated_extra(
            "STORED GENERATED, WITHOUT SYSTEM VERSIONING"
        ));
        assert!(!is_generated_extra("DEFAULT_GENERATED"));
        assert!(!is_generated_extra(
            "DEFAULT_GENERATED on update CURRENT_TIMESTAMP"
        ));
        assert!(!is_generated_extra("auto_increment"));
        assert!(!is_generated_extra(""));
    }

    /// JSON 列はバイナリの文字コードでも文字列として扱うことを確かめる。
    #[test]
    fn json_is_text() {
        let json = Column::new(ColumnType::MYSQL_TYPE_JSON).with_character_set(BINARY_CHARSET);
        assert!(!is_binary_column(&json));
        let blob = Column::new(ColumnType::MYSQL_TYPE_BLOB).with_character_set(BINARY_CHARSET);
        assert!(is_binary_column(&blob));
        let text = Column::new(ColumnType::MYSQL_TYPE_BLOB).with_character_set(255);
        assert!(!is_binary_column(&text));
        assert_eq!(column_meta(&text).type_name, "TEXT");
    }

    /// テーブルの列には出どころ（別名を含む）を付け、式の列には付けないことを確かめる。
    #[test]
    fn column_origins() {
        let aliased = Column::new(ColumnType::MYSQL_TYPE_VAR_STRING)
            .with_schema(b"shop")
            .with_table(b"h")
            .with_org_table(b"history")
            .with_name(b"n")
            .with_org_name(b"name");
        assert_eq!(
            column_meta(&aliased).origin,
            Some(ColumnOrigin {
                database: "shop".into(),
                table: "history".into(),
                table_alias: "h".into(),
                column: "name".into(),
            })
        );
        let expression = Column::new(ColumnType::MYSQL_TYPE_LONGLONG).with_name(b"COUNT(*)");
        assert_eq!(column_meta(&expression).origin, None);
    }

    /// 接続オプションでソケットへの切り替えを止め、SSL の設定が反映されることを確かめる。
    #[test]
    fn builds_options() {
        let params = MysqlConnectParams {
            host: "127.0.0.1".into(),
            port: 13306,
            user: "app".into(),
            password: "secret".into(),
            database: Some("  ".into()),
            ssl_mode: SslMode::Verify,
            tls_hostname: Some("db.internal".into()),
            connect_timeout: Duration::from_secs(5),
        };
        let opts = build_opts(&params);
        assert!(!opts.prefer_socket());
        assert!(opts.client_found_rows());
        assert_eq!(opts.db_name(), None);
        assert!(opts.ssl_opts().is_some());
        let plain = build_opts(&MysqlConnectParams {
            ssl_mode: SslMode::Disabled,
            ..params
        });
        assert!(plain.ssl_opts().is_none());
    }
}
