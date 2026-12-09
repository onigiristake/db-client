pub mod dump;
pub mod edit;
pub mod export;
pub mod ident;
pub mod mysql;
pub mod mysqldump;
pub mod sqlite;
pub mod value;

use std::collections::BTreeMap;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use self::dump::{DumpControl, DumpPlan, DumpSink, ProgressFn};
use self::edit::PlannedStatement;
use self::export::RowSink;
use self::ident::{Dialect, qualified, quote_ident};
use self::value::{CellValue, RawCell};
use crate::error::{AppError, AppResult};

pub const MAX_PAGE_SIZE: u32 = 10_000;
pub const EXPRESSION_KEY_PART: &str = "（式）";
const READ_ONLY_KEYWORDS: [&str; 8] = [
    "select", "show", "describe", "desc", "explain", "with", "table", "values",
];
const WRITE_KEYWORDS: [&str; 5] = ["insert", "update", "delete", "replace", "merge"];

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TableDdl {
    pub head: String,
    pub tail: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ColumnOrigin {
    pub database: String,
    pub table: String,
    pub table_alias: String,
    pub column: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ColumnMeta {
    pub name: String,
    pub type_name: String,
    pub numeric: bool,
    pub binary: bool,
    pub origin: Option<ColumnOrigin>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResultSet {
    pub columns: Vec<ColumnMeta>,
    pub rows: Vec<Vec<RawCell>>,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QueryOutput {
    Rows(ResultSet),
    Affected {
        affected_rows: u64,
        last_insert_id: Option<u64>,
        info: String,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum StatementOutput {
    Rows {
        columns: Vec<ColumnMeta>,
        rows: Vec<Vec<CellValue>>,
        truncated: bool,
    },
    Affected {
        affected_rows: u64,
        last_insert_id: Option<u64>,
        info: String,
    },
}

impl From<QueryOutput> for StatementOutput {
    /// ドライバの結果を画面表示用に変換する。
    ///
    /// 引数: `output` はドライバの結果。
    /// 戻り値: 表示用の結果。
    fn from(output: QueryOutput) -> Self {
        match output {
            QueryOutput::Rows(set) => StatementOutput::Rows {
                columns: set.columns,
                rows: display_rows(set.rows),
                truncated: set.truncated,
            },
            QueryOutput::Affected {
                affected_rows,
                last_insert_id,
                info,
            } => StatementOutput::Affected {
                affected_rows,
                last_insert_id,
                info,
            },
        }
    }
}

/// 行の値をすべて表示用に変換する。
///
/// 引数: `rows` は元の値。
/// 戻り値: 表示用の値。
pub fn display_rows(rows: Vec<Vec<RawCell>>) -> Vec<Vec<CellValue>> {
    rows.into_iter()
        .map(|row| row.into_iter().map(RawCell::into_display).collect())
        .collect()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatementResult {
    pub index: usize,
    pub outputs: Vec<StatementOutput>,
    pub error: Option<AppError>,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum TableKind {
    Table,
    View,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TableInfo {
    pub name: String,
    pub kind: TableKind,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ColumnInfo {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub default_value: Option<String>,
    pub primary_key: bool,
    pub auto_increment: bool,
    pub generated: bool,
    pub comment: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IndexInfo {
    pub name: String,
    pub unique: bool,
    pub primary: bool,
    pub columns: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TableDetail {
    pub kind: TableKind,
    pub columns: Vec<ColumnInfo>,
    pub indexes: Vec<IndexInfo>,
    pub key_columns: Vec<String>,
}

/// 行を特定するのに使う列を選ぶ。主キーを優先し、なければ NOT NULL の列だけでできたユニークキーを使う。
/// 式を含むインデックス（列名が `EXPRESSION_KEY_PART`）は、どの列とも一致しないため候補にならない。
/// ビューは編集できないので空を返す。
///
/// 引数: `kind` はテーブルかビューか、`columns` は列、`indexes` はインデックス。
/// 戻り値: キー列（見つからなければ空）。
pub fn pick_key_columns(
    kind: TableKind,
    columns: &[ColumnInfo],
    indexes: &[IndexInfo],
) -> Vec<String> {
    if kind == TableKind::View {
        return Vec::new();
    }
    if let Some(primary) = indexes.iter().find(|index| index.primary) {
        return primary.columns.clone();
    }
    let not_null = |name: &String| columns.iter().any(|c| &c.name == name && !c.nullable);
    indexes
        .iter()
        .find(|index| {
            index.unique && !index.columns.is_empty() && index.columns.iter().all(not_null)
        })
        .map(|index| index.columns.clone())
        .unwrap_or_default()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableRowsRequest {
    pub database: String,
    pub table: String,
    #[serde(default)]
    pub filter: Option<String>,
    #[serde(default)]
    pub order_by: Option<String>,
    #[serde(default)]
    pub descending: bool,
    pub limit: u32,
    #[serde(default)]
    pub offset: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableRows {
    pub kind: TableKind,
    pub columns: Vec<ColumnMeta>,
    pub rows: Vec<Vec<CellValue>>,
    pub has_more: bool,
    pub key_columns: Vec<String>,
    pub auto_increment_columns: Vec<String>,
    pub generated_columns: Vec<String>,
}

/// テーブルデータ画面の SELECT 文を組み立てる。1 行多く取り、次のページがあるかを判定できるようにする。
///
/// 引数: `dialect` は DB の種類、`request` は条件。
/// 戻り値: SELECT 文。
pub fn build_table_select(dialect: Dialect, request: &TableRowsRequest) -> AppResult<String> {
    if request.limit == 0 || request.limit > MAX_PAGE_SIZE {
        return Err(AppError::invalid(format!(
            "1 ページの行数は 1〜{MAX_PAGE_SIZE} 行で指定してください"
        )));
    }
    let mut sql = format!(
        "SELECT * FROM {}",
        qualified(dialect, &request.database, &request.table)
    );
    if let Some(filter) = request
        .filter
        .as_deref()
        .map(str::trim)
        .filter(|f| !f.is_empty())
    {
        if filter.contains(';') {
            return Err(AppError::invalid("絞り込み条件に ; は使えません"));
        }
        sql.push_str(" WHERE (\n");
        sql.push_str(filter);
        sql.push_str("\n)");
    }
    if let Some(column) = request.order_by.as_deref().filter(|c| !c.is_empty()) {
        sql.push_str(&format!(
            " ORDER BY {} {}",
            quote_ident(dialect, column),
            if request.descending { "DESC" } else { "ASC" }
        ));
    }
    sql.push_str(&format!(
        " LIMIT {} OFFSET {}",
        u64::from(request.limit) + 1,
        request.offset
    ));
    Ok(sql)
}

pub enum DbConnection {
    Mysql(mysql::MysqlDb),
    Sqlite(sqlite::SqliteDb),
}

impl DbConnection {
    /// SQL の方言を返す。
    ///
    /// 戻り値: MySQL か SQLite。
    pub fn dialect(&self) -> Dialect {
        match self {
            DbConnection::Mysql(_) => Dialect::Mysql,
            DbConnection::Sqlite(_) => Dialect::Sqlite,
        }
    }

    /// サーバ（ライブラリ）のバージョンを返す。
    ///
    /// 戻り値: バージョン文字列。
    pub fn server_version(&self) -> String {
        match self {
            DbConnection::Mysql(db) => db.server_version().to_owned(),
            DbConnection::Sqlite(db) => db.version().to_owned(),
        }
    }

    /// エディタ用の接続で SQL を順に実行する。エラーが出たらそこで止める。
    ///
    /// 引数: `statements` は 1 文ずつに分けた SQL、`row_limit` は結果の取得上限。
    /// 戻り値: 文ごとの結果。
    pub async fn execute(&self, statements: Vec<String>, row_limit: usize) -> Vec<StatementResult> {
        match self {
            DbConnection::Mysql(db) => db.execute(&statements, row_limit).await,
            DbConnection::Sqlite(db) => db.execute(statements, row_limit).await,
        }
    }

    /// エディタ用の接続を DB の読み取り専用モードにする・戻す（MySQL・MariaDB は READ ONLY のトランザクション、
    /// SQLite は `query_only`）。編集の適用など、ほかの接続には影響しない。
    ///
    /// 引数: `read_only` は読み取り専用にするか。
    /// 戻り値: 成功時は `()`。
    pub async fn set_read_only(&self, read_only: bool) -> AppResult<()> {
        match self {
            DbConnection::Mysql(db) => db.set_read_only(read_only).await,
            DbConnection::Sqlite(db) => db.set_read_only(read_only).await,
        }
    }

    /// 実行中のクエリを止める。
    ///
    /// 戻り値: 成功時は `()`。
    pub async fn cancel(&self) -> AppResult<()> {
        match self {
            DbConnection::Mysql(db) => db.cancel().await,
            DbConnection::Sqlite(db) => {
                db.cancel();
                Ok(())
            }
        }
    }

    /// エディタ用の接続で選ばれている DB（スキーマ）を返す。
    ///
    /// 戻り値: 選ばれていれば名前。
    pub async fn current_database(&self) -> AppResult<Option<String>> {
        match self {
            DbConnection::Mysql(db) => db.current_database().await,
            DbConnection::Sqlite(_) => Ok(Some("main".to_owned())),
        }
    }

    /// DB（スキーマ）の一覧を返す。
    ///
    /// 戻り値: 名前の一覧。
    pub async fn databases(&self) -> AppResult<Vec<String>> {
        match self {
            DbConnection::Mysql(db) => db.databases().await,
            DbConnection::Sqlite(db) => db.databases().await,
        }
    }

    /// テーブルとビューの一覧を返す。
    ///
    /// 引数: `database` は DB（スキーマ）名。
    /// 戻り値: テーブルの一覧。
    pub async fn tables(&self, database: &str) -> AppResult<Vec<TableInfo>> {
        match self {
            DbConnection::Mysql(db) => db.tables(database).await,
            DbConnection::Sqlite(db) => db.tables(database).await,
        }
    }

    /// テーブルの列・インデックス・編集用のキー列を返す。
    ///
    /// 引数: `database` は DB 名、`table` はテーブル名。
    /// 戻り値: テーブルの構造。
    pub async fn table_detail(&self, database: &str, table: &str) -> AppResult<TableDetail> {
        match self {
            DbConnection::Mysql(db) => db.table_detail(database, table).await,
            DbConnection::Sqlite(db) => db.table_detail(database, table).await,
        }
    }

    /// テーブルの CREATE 文を返す。
    ///
    /// 引数: `database` は DB 名、`table` はテーブル名。
    /// 戻り値: CREATE 文。
    pub async fn ddl(&self, database: &str, table: &str) -> AppResult<String> {
        match self {
            DbConnection::Mysql(db) => db.ddl(database, table).await,
            DbConnection::Sqlite(db) => db.ddl(database, table).await,
        }
    }

    /// SQL 補完用にテーブル名と列名の対応を返す。
    ///
    /// 引数: `database` は DB 名。
    /// 戻り値: テーブル名から列名の一覧への対応。
    pub async fn completion(&self, database: &str) -> AppResult<BTreeMap<String, Vec<String>>> {
        match self {
            DbConnection::Mysql(db) => db.completion(database).await,
            DbConnection::Sqlite(db) => db.completion(database).await,
        }
    }

    /// テーブルデータ画面の 1 ページ分を返す。
    ///
    /// 引数: `request` は条件。
    /// 戻り値: 行と編集用のキー列、自動採番の列と生成列の名前。
    pub async fn table_rows(&self, request: &TableRowsRequest) -> AppResult<TableRows> {
        let detail = self.table_detail(&request.database, &request.table).await?;
        let sql = build_table_select(self.dialect(), request)?;
        let limit = request.limit as usize;
        let set = match self {
            DbConnection::Mysql(db) => db.fetch(&sql, limit).await?,
            DbConnection::Sqlite(db) => db.fetch(sql, limit).await?,
        };
        let keys_visible = detail
            .key_columns
            .iter()
            .all(|key| set.columns.iter().any(|column| &column.name == key));
        let column_names = |matches: fn(&ColumnInfo) -> bool| {
            detail
                .columns
                .iter()
                .filter(|column| matches(column))
                .map(|column| column.name.clone())
                .collect::<Vec<_>>()
        };
        let auto_increment_columns = column_names(|column| column.auto_increment);
        let generated_columns = column_names(|column| column.generated);
        Ok(TableRows {
            kind: detail.kind,
            columns: set.columns,
            rows: display_rows(set.rows),
            has_more: set.truncated,
            key_columns: if keys_visible {
                detail.key_columns
            } else {
                Vec::new()
            },
            auto_increment_columns,
            generated_columns,
        })
    }

    /// 編集の文を 1 つのトランザクションで実行する。どれかが 1 行以外に作用したら全体を取り消す。
    ///
    /// 引数: `statements` は実行する文。
    /// 戻り値: 作用した行数の合計。
    pub async fn apply(&self, statements: Vec<PlannedStatement>) -> AppResult<u64> {
        match self {
            DbConnection::Mysql(db) => db.apply(&statements).await,
            DbConnection::Sqlite(db) => db.apply(statements).await,
        }
    }

    /// テーブルの CREATE 文を、データより前に書く本体と、後に書くインデックス・トリガーに分けて返す。
    ///
    /// 引数: `database` は DB 名、`table` はテーブル名。
    /// 戻り値: CREATE 文。
    pub async fn ddl_parts(&self, database: &str, table: &str) -> AppResult<TableDdl> {
        match self {
            DbConnection::Mysql(db) => Ok(TableDdl {
                head: db.ddl(database, table).await?,
                tail: Vec::new(),
            }),
            DbConnection::Sqlite(db) => db.ddl_parts(database, table).await,
        }
    }

    /// エディタ用の接続で SQL を実行し、結果をすべて書き出す。画面の結果と同じ DB・セッション状態で実行する。
    /// 再実行で更新が起きないよう、読み取りの SQL だけを受け付ける。
    ///
    /// 引数: `sql` は SELECT 文、`sink` は書き出し役。
    /// 戻り値: 書いた行数。
    pub async fn export(&self, sql: String, sink: Box<dyn RowSink>) -> AppResult<u64> {
        match self {
            DbConnection::Mysql(db) => {
                if !is_read_query(&sql, Dialect::Mysql) {
                    return Err(AppError::invalid(
                        "エクスポートできるのは SELECT などの読み取りの SQL だけです",
                    ));
                }
                db.export(&sql, sink).await
            }
            DbConnection::Sqlite(db) => db.export(sql, sink).await,
        }
    }

    /// DB（スキーマ）全体を、指定したテーブル・ビューごと書き出す。MySQL はプールの接続、SQLite はエディタ用の接続で読む。
    ///
    /// 引数: `plan` は対象と生成列の扱い、`sink` は書き出し役、`control` は中止の合図、`progress` は進み具合の通知先。
    /// 戻り値: 書いた行数の合計。
    pub async fn dump(
        &self,
        plan: DumpPlan,
        sink: Box<dyn DumpSink>,
        control: Arc<DumpControl>,
        progress: ProgressFn,
    ) -> AppResult<u64> {
        match self {
            DbConnection::Mysql(db) => db.dump(&plan, sink, &control, &progress).await,
            DbConnection::Sqlite(db) => db.dump(plan, sink, control, progress).await,
        }
    }

    /// 書き出しの読み出しが進行中なら、DB 側で実行中の処理を止める（MySQL は `KILL QUERY`、SQLite は中断）。
    /// 中止の合図そのものは呼び出し側で立てておく。合図だけでも次の行で止まるため、DB 側で止められなくてもログに残すだけにする
    /// （書き出しが先に終わって接続が切れていた場合など）。
    ///
    /// 引数: `control` は中止の合図。
    pub async fn cancel_dump(&self, control: &DumpControl) {
        if !control.is_active() {
            return;
        }
        match self {
            DbConnection::Mysql(db) => {
                if let Some(conn_id) = control.connection()
                    && let Err(err) = db.kill(conn_id).await
                {
                    tracing::warn!("書き出しの問い合わせを止められません: {err}");
                }
            }
            DbConnection::Sqlite(db) => db.cancel(),
        }
    }

    /// 接続が使えるかを確かめる。
    ///
    /// 戻り値: 使えれば `()`。
    pub async fn ping(&self) -> AppResult<()> {
        match self {
            DbConnection::Mysql(db) => db.ping().await,
            DbConnection::Sqlite(_) => Ok(()),
        }
    }

    /// 接続を閉じる。
    pub async fn close(self) {
        match self {
            DbConnection::Mysql(db) => db.close().await,
            DbConnection::Sqlite(db) => db.close(),
        }
    }
}

/// 先頭の空白とコメント（`--`、`/* */`、MySQL の `#`）を取り除く。MySQL の実行可能コメント `/*!` は残す。
///
/// 引数: `sql` は SQL、`dialect` は方言。
/// 戻り値: コードが始まる位置からの SQL。
pub fn strip_leading_comments(sql: &str, dialect: Dialect) -> &str {
    let mut rest = sql.trim_start();
    loop {
        if rest.starts_with("--") || (dialect == Dialect::Mysql && rest.starts_with('#')) {
            rest = rest
                .find('\n')
                .map_or("", |end| &rest[end + 1..])
                .trim_start();
        } else if rest.starts_with("/*") && !rest.starts_with("/*!") {
            rest = rest
                .find("*/")
                .map_or("", |end| &rest[end + 2..])
                .trim_start();
        } else {
            return rest;
        }
    }
}

/// 読み取りだけの SQL かを返す。先頭の語で判断し、`WITH` は書き込みの語を含まないときだけ読み取りとみなす。
///
/// 引数: `sql` は SQL、`dialect` は方言。
/// 戻り値: 読み取りだけなら `true`。
pub fn is_read_query(sql: &str, dialect: Dialect) -> bool {
    let body = strip_leading_comments(sql, dialect).to_ascii_lowercase();
    let mut words = body
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .filter(|word| !word.is_empty());
    let Some(first) = words.next() else {
        return false;
    };
    if !READ_ONLY_KEYWORDS.contains(&first) {
        return false;
    }
    first != "with" || !words.any(|word| WRITE_KEYWORDS.contains(&word))
}

/// 一定の範囲に収まる経過時間をミリ秒で返す。
///
/// 引数: `started` は開始時刻。
/// 戻り値: 経過ミリ秒。
pub fn elapsed_ms(started: std::time::Instant) -> u64 {
    u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// テスト用の列を作る。
    ///
    /// 引数: `name` は列名、`nullable` は NULL を許すか。
    /// 戻り値: 列の情報。
    fn column(name: &str, nullable: bool) -> ColumnInfo {
        ColumnInfo {
            name: name.into(),
            data_type: "int".into(),
            nullable,
            default_value: None,
            primary_key: false,
            auto_increment: false,
            generated: false,
            comment: None,
        }
    }

    /// テスト用のインデックスを作る。
    ///
    /// 引数: `name` は名前、`unique` はユニークか、`primary` は主キーか、`columns` は列。
    /// 戻り値: インデックスの情報。
    fn index(name: &str, unique: bool, primary: bool, columns: &[&str]) -> IndexInfo {
        IndexInfo {
            name: name.into(),
            unique,
            primary,
            columns: columns.iter().map(|c| (*c).to_owned()).collect(),
        }
    }

    /// 主キー → NOT NULL のユニークキー → なし、の順で選ぶことを確かめる。
    #[test]
    fn picks_key_columns() {
        let columns = vec![
            column("id", false),
            column("email", false),
            column("nick", true),
        ];
        let with_pk = vec![
            index("uniq_email", true, false, &["email"]),
            index("PRIMARY", true, true, &["id"]),
        ];
        assert_eq!(
            pick_key_columns(TableKind::Table, &columns, &with_pk),
            vec!["id"]
        );
        let unique_only = vec![
            index("uniq_nick", true, false, &["nick"]),
            index("uniq_email", true, false, &["email"]),
        ];
        assert_eq!(
            pick_key_columns(TableKind::Table, &columns, &unique_only),
            vec!["email"]
        );
        let none = vec![index("idx", false, false, &["id"])];
        assert!(pick_key_columns(TableKind::Table, &columns, &none).is_empty());
        assert!(pick_key_columns(TableKind::View, &columns, &with_pk).is_empty());
    }

    /// 先頭のコメントを取り除き、読み取りの SQL かを判定できることを確かめる。
    #[test]
    fn detects_read_queries() {
        assert_eq!(
            strip_leading_comments("  -- a\n/* b */\n# c\nSELECT 1", Dialect::Mysql),
            "SELECT 1"
        );
        assert_eq!(
            strip_leading_comments("# c\nSELECT 1", Dialect::Sqlite),
            "# c\nSELECT 1"
        );
        assert!(is_read_query("-- x\nSELECT * FROM t", Dialect::Mysql));
        assert!(is_read_query("show tables", Dialect::Mysql));
        assert!(is_read_query(
            "WITH a AS (SELECT 1) SELECT * FROM a",
            Dialect::Mysql
        ));
        assert!(!is_read_query(
            "WITH a AS (SELECT 1) DELETE FROM t",
            Dialect::Mysql
        ));
        assert!(!is_read_query("CALL p()", Dialect::Mysql));
        assert!(!is_read_query("INSERT INTO t VALUES (1)", Dialect::Mysql));
        assert!(!is_read_query("/* only */", Dialect::Mysql));
    }

    /// SELECT 文の組み立てと入力の検査を確かめる。
    #[test]
    fn builds_table_select() {
        let mut request = TableRowsRequest {
            database: "shop".into(),
            table: "items".into(),
            filter: Some(" price > 100 ".into()),
            order_by: Some("name".into()),
            descending: true,
            limit: 100,
            offset: 200,
        };
        assert_eq!(
            build_table_select(Dialect::Mysql, &request).unwrap(),
            "SELECT * FROM `shop`.`items` WHERE (\nprice > 100\n) ORDER BY `name` DESC LIMIT 101 OFFSET 200"
        );
        request.filter = Some("1=1; DROP TABLE items".into());
        assert!(build_table_select(Dialect::Mysql, &request).is_err());
        request.filter = None;
        request.order_by = None;
        request.limit = 0;
        assert!(build_table_select(Dialect::Sqlite, &request).is_err());
        request.limit = 10;
        assert_eq!(
            build_table_select(Dialect::Sqlite, &request).unwrap(),
            "SELECT * FROM \"shop\".\"items\" LIMIT 11 OFFSET 200"
        );
    }
}
