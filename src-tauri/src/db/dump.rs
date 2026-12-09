use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

use super::export::{
    ExportFormat, InsertBatch, InsertFormat, JsonRowFormat, MYSQL_DUMP_FOOTER, MYSQL_DUMP_HEADER,
    PendingFile, RowWriter, UTF8_BOM, csv_error, csv_fields, write_statement,
};
use super::ident::{Dialect, quote_ident};
use super::value::RawCell;
use super::{ColumnMeta, TableDdl, TableKind};
use crate::error::{AppError, AppResult, ErrorKind};

pub const EXPORT_PROGRESS_EVENT: &str = "export-progress";
const MYSQL_FOREIGN_KEYS_OFF: &str =
    "/*!40014 SET @OLD_FOREIGN_KEY_CHECKS=@@FOREIGN_KEY_CHECKS, FOREIGN_KEY_CHECKS=0 */;\n\n";
const MYSQL_FOREIGN_KEYS_RESTORE: &str =
    "\n/*!40014 SET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS */;";
const SQLITE_DUMP_HEADER: &str = "PRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;\n\n";
const SQLITE_DUMP_FOOTER: &str = "COMMIT;\n";
const CSV_FLUSH_BYTES: usize = 64 * 1024;
const CSV_EXTENSION: &str = "csv";
const DEFINER_KEYWORD: &str = "DEFINER=";
const VIEW_KEYWORD: &str = " VIEW ";
const WINDOWS_RESERVED_NAMES: [&str; 22] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DumpOptions {
    pub format: ExportFormat,
    pub path: String,
    pub objects: Vec<String>,
    #[serde(default)]
    pub include_ddl: bool,
    #[serde(default)]
    pub drop_if_exists: bool,
    #[serde(default)]
    pub exclude_generated: bool,
    pub export_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DumpSummary {
    pub objects: usize,
    pub rows: u64,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DumpObject {
    pub name: String,
    pub kind: TableKind,
}

#[derive(Debug, Clone)]
pub struct DumpPlan {
    pub database: String,
    pub objects: Vec<DumpObject>,
    pub exclude_generated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DumpProgress {
    pub export_id: String,
    pub done: usize,
    pub total: usize,
    pub name: String,
}

pub type ProgressFn = Arc<dyn Fn(usize, &str) + Send + Sync>;

#[derive(Debug, Default)]
pub struct DumpControl {
    cancelled: AtomicBool,
    active: AtomicBool,
    connection_id: AtomicU32,
}

impl DumpControl {
    /// 中止を求める。書き出し中の行や次のテーブルの手前で止まる。
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
    }

    /// 中止を求められていれば `Cancelled` のエラーを返す。
    ///
    /// 戻り値: 続けてよければ `()`。
    pub fn check(&self) -> AppResult<()> {
        if self.cancelled.load(Ordering::SeqCst) {
            Err(AppError::cancelled())
        } else {
            Ok(())
        }
    }

    /// DB からの読み出しが進行中かを切り替える。中止のときに、読み出し中だけ DB 側の処理を止めるため。
    ///
    /// 引数: `active` は進行中なら `true`。
    pub fn set_active(&self, active: bool) {
        self.active.store(active, Ordering::SeqCst);
    }

    /// DB からの読み出しが進行中かを返す。
    ///
    /// 戻り値: 進行中なら `true`。
    pub fn is_active(&self) -> bool {
        self.active.load(Ordering::SeqCst)
    }

    /// 書き出しに使っている MySQL の接続 ID を覚える（中止のときに `KILL QUERY` を送るため）。
    ///
    /// 引数: `id` は接続 ID。
    pub fn set_connection(&self, id: u32) {
        self.connection_id.store(id, Ordering::SeqCst);
    }

    /// 書き出しに使っている MySQL の接続 ID を返す。
    ///
    /// 戻り値: 接続 ID。まだなければ `None`。
    pub fn connection(&self) -> Option<u32> {
        Some(self.connection_id.load(Ordering::SeqCst)).filter(|id| *id != 0)
    }
}

#[derive(Default)]
pub struct DumpRegistry {
    running: Mutex<HashMap<String, (String, Arc<DumpControl>)>>,
}

pub struct DumpRegistration<'a> {
    registry: &'a DumpRegistry,
    export_id: String,
    control: Arc<DumpControl>,
}

impl DumpRegistration<'_> {
    /// 中止の合図を返す。
    ///
    /// 戻り値: 中止の合図。
    pub fn control(&self) -> Arc<DumpControl> {
        self.control.clone()
    }
}

impl Drop for DumpRegistration<'_> {
    /// 書き出しが終わったら一覧から外す。
    fn drop(&mut self) {
        self.registry.lock().remove(&self.export_id);
    }
}

impl DumpRegistry {
    /// 一覧を開く。他のスレッドで失敗していても中身は使えるため、毒された状態からも取り出す。
    ///
    /// 戻り値: 実行中の書き出しの一覧。
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, (String, Arc<DumpControl>)>> {
        self.running
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// 書き出しを実行中として登録する。戻り値を手放すと一覧から外れる。
    ///
    /// 引数: `export_id` は画面が決めた書き出しの ID、`session_id` はセッション ID。
    /// 戻り値: 登録。同じ ID が実行中ならエラー。
    pub fn register(&self, export_id: &str, session_id: &str) -> AppResult<DumpRegistration<'_>> {
        if export_id.trim().is_empty() {
            return Err(AppError::invalid("書き出しの ID がありません"));
        }
        let control = Arc::new(DumpControl::default());
        let mut running = self.lock();
        if running.contains_key(export_id) {
            return Err(AppError::invalid("同じ ID の書き出しが実行中です"));
        }
        running.insert(
            export_id.to_owned(),
            (session_id.to_owned(), control.clone()),
        );
        Ok(DumpRegistration {
            registry: self,
            export_id: export_id.to_owned(),
            control,
        })
    }

    /// 実行中の書き出しを探す。
    ///
    /// 引数: `export_id` は書き出しの ID。
    /// 戻り値: セッション ID と中止の合図。終わっていれば `None`。
    pub fn get(&self, export_id: &str) -> Option<(String, Arc<DumpControl>)> {
        self.lock().get(export_id).cloned()
    }
}

pub trait DumpSink: RowWriter {
    /// ビューの行を書き出すかを返す（SQL では書かず、定義だけを書く）。
    ///
    /// 戻り値: 行を書くなら `true`。
    fn wants_view_rows(&self) -> bool;

    /// CREATE 文が要るかを返す。
    ///
    /// 戻り値: 要るなら `true`。
    fn wants_ddl(&self) -> bool;

    /// テーブル（またはビューの行）の書き出しを始める。
    ///
    /// 引数: `object` は対象、`ddl` はテーブルの CREATE 文（要らなければ `None`）。
    /// 戻り値: 成功時は `()`。
    fn begin_object(&mut self, object: &DumpObject, ddl: Option<&TableDdl>) -> AppResult<()>;

    /// テーブル（またはビューの行）の書き出しを終える。
    ///
    /// 戻り値: 成功時は `()`。
    fn end_object(&mut self) -> AppResult<()>;

    /// ビューの定義を書く。
    ///
    /// 引数: `name` はビュー名、`ddl` は CREATE VIEW 文とビューのトリガー。
    /// 戻り値: 成功時は `()`。
    fn view_definition(&mut self, name: &str, ddl: &TableDdl) -> AppResult<()>;

    /// 終わりの処理をして、保存先のファイルを置き換える。
    ///
    /// 戻り値: 書いた行数の合計。
    fn finish(&mut self) -> AppResult<u64>;
}

/// 形式に合わせて、DB 全体の書き出し役を作る。
///
/// 引数: `options` は形式・保存先・オプション、`dialect` は DB の種類、`database` は DB 名（JSON に書く）。
/// 戻り値: 書き出し役。
pub fn create_dump_sink(
    options: &DumpOptions,
    dialect: Dialect,
    database: &str,
) -> AppResult<Box<dyn DumpSink>> {
    if options.path.trim().is_empty() {
        return Err(AppError::invalid("保存先を指定してください"));
    }
    let file = PendingFile::create(Path::new(&options.path))?;
    Ok(match options.format {
        ExportFormat::Sql => Box::new(SqlDump::new(
            file,
            dialect,
            options.include_ddl,
            options.include_ddl && options.drop_if_exists,
        )?),
        ExportFormat::Json => Box::new(JsonDump::new(file, database)?),
        ExportFormat::Csv => Box::new(ZipCsvDump::new(file)),
    })
}

/// 中止を求められたら行の受け取りを止める書き出し役の包み。
pub struct Cancellable<'a> {
    inner: &'a mut dyn RowWriter,
    control: &'a DumpControl,
}

impl<'a> Cancellable<'a> {
    /// 書き出し役を包む。
    ///
    /// 引数: `inner` は書き出し役、`control` は中止の合図。
    /// 戻り値: 包んだ書き出し役。
    pub fn new(inner: &'a mut dyn RowWriter, control: &'a DumpControl) -> Self {
        Self { inner, control }
    }
}

impl RowWriter for Cancellable<'_> {
    /// 中止を求められていなければ、列の情報を渡す。
    ///
    /// 引数: `columns` は列の情報。
    /// 戻り値: 成功時は `()`。中止なら `Cancelled`。
    fn begin(&mut self, columns: &[ColumnMeta]) -> AppResult<()> {
        self.control.check()?;
        self.inner.begin(columns)
    }

    /// 中止を求められていなければ、1 行を渡す。
    ///
    /// 引数: `cells` は行の値。
    /// 戻り値: 成功時は `()`。中止なら `Cancelled`。
    fn row(&mut self, cells: &[RawCell]) -> AppResult<()> {
        self.control.check()?;
        self.inner.row(cells)
    }
}

/// SELECT する列の並びを作る。生成列を除く指定なら除き、書ける列がなければエラーにする。
///
/// 引数: `dialect` は DB の種類、`table` はテーブル名、`columns` は列名と生成列かどうか、`exclude_generated` は生成列を除くか。
/// 戻り値: 引用済みの列名をカンマでつないだもの。
pub fn select_columns(
    dialect: Dialect,
    table: &str,
    columns: &[(String, bool)],
    exclude_generated: bool,
) -> AppResult<String> {
    let names: Vec<String> = columns
        .iter()
        .filter(|(_, generated)| !(exclude_generated && *generated))
        .map(|(name, _)| quote_ident(dialect, name))
        .collect();
    if names.is_empty() {
        return Err(AppError::invalid(format!(
            "テーブル {table} には書き出せる列がありません"
        )));
    }
    Ok(names.join(", "))
}

/// MySQL のビュー定義から `DEFINER=...` を除く。復元先にその作成者がいなくても作れるようにするため。
/// 本体（`VIEW` より後ろ）には触れない。
///
/// 引数: `ddl` は `SHOW CREATE VIEW` の CREATE 文。
/// 戻り値: `DEFINER` を除いた CREATE 文。
pub fn strip_definer(ddl: &str) -> String {
    let upper = ddl.to_ascii_uppercase();
    let Some(view_at) = upper.find(VIEW_KEYWORD) else {
        return ddl.to_owned();
    };
    let Some(start) = upper[..view_at].find(DEFINER_KEYWORD) else {
        return ddl.to_owned();
    };
    let bytes = ddl.as_bytes();
    let mut end = skip_token(bytes, start + DEFINER_KEYWORD.len());
    if bytes.get(end) == Some(&b'@') {
        end = skip_token(bytes, end + 1);
    }
    format!("{}{}", &ddl[..start], ddl[end..].trim_start())
}

/// 引用符で囲まれた名前（二重の引用符はそのまま含む）か、空白・`@` までの語を読み飛ばす。
///
/// 引数: `bytes` は文字列のバイト列、`start` は読み始める位置。
/// 戻り値: 読み終えた位置。
fn skip_token(bytes: &[u8], start: usize) -> usize {
    match bytes.get(start) {
        Some(&quote) if matches!(quote, b'`' | b'\'' | b'"') => {
            let mut pos = start + 1;
            while pos < bytes.len() {
                if bytes[pos] == quote {
                    if bytes.get(pos + 1) == Some(&quote) {
                        pos += 2;
                        continue;
                    }
                    return pos + 1;
                }
                pos += 1;
            }
            pos
        }
        _ => {
            let mut pos = start;
            while pos < bytes.len() && !bytes[pos].is_ascii_whitespace() && bytes[pos] != b'@' {
                pos += 1;
            }
            pos
        }
    }
}

/// ビュー定義を、参照されるビューが先になるよう並べる。MySQL の定義はバッククォート付きの名前で参照を読む。
/// 依存が循環していれば、残りは元の順（名前順）のまま後ろに付ける。SQLite は作成時に参照先を確かめないため並べ替えない。
///
/// 引数: `dialect` は DB の種類、`views` はビュー名と定義（名前順）。
/// 戻り値: 並べ替えた定義。
pub fn ordered_views(dialect: Dialect, views: Vec<(String, TableDdl)>) -> Vec<(String, TableDdl)> {
    if dialect != Dialect::Mysql || views.len() < 2 {
        return views;
    }
    let quoted: Vec<String> = views
        .iter()
        .map(|(name, _)| quote_ident(dialect, name))
        .collect();
    let dependencies: Vec<Vec<usize>> = views
        .iter()
        .enumerate()
        .map(|(index, (_, ddl))| {
            quoted
                .iter()
                .enumerate()
                .filter(|(other, name)| *other != index && ddl.head.contains(name.as_str()))
                .map(|(other, _)| other)
                .collect()
        })
        .collect();
    let mut placed = vec![false; views.len()];
    let mut order = Vec::with_capacity(views.len());
    while let Some(next) = (0..views.len())
        .find(|&index| !placed[index] && dependencies[index].iter().all(|&dep| placed[dep]))
    {
        placed[next] = true;
        order.push(next);
    }
    order.extend((0..views.len()).filter(|&index| !placed[index]));
    let mut slots: Vec<Option<(String, TableDdl)>> = views.into_iter().map(Some).collect();
    order
        .into_iter()
        .filter_map(|index| slots[index].take())
        .collect()
}

/// ZIP の中のファイル名に使えない文字を `_` にし、Windows で使えない名前を避ける。
///
/// 引数: `name` はテーブル名。
/// 戻り値: 拡張子を除いたファイル名。
fn file_stem(name: &str) -> String {
    let replaced: String = name
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = replaced.trim_end_matches(['.', ' ']);
    if trimmed.is_empty() {
        return "_".to_owned();
    }
    if WINDOWS_RESERVED_NAMES
        .iter()
        .any(|reserved| reserved.eq_ignore_ascii_case(trimmed))
    {
        return format!("_{trimmed}");
    }
    trimmed.to_owned()
}

/// ZIP のエラーを変換する。
///
/// 引数: `err` は元のエラー。
/// 戻り値: 種類が `Io` のエラー。
fn zip_error(err: zip::result::ZipError) -> AppError {
    AppError::new(ErrorKind::Io, format!("ZIP を書き込めません: {err}"))
}

struct SqlDump {
    file: PendingFile,
    dialect: Dialect,
    include_ddl: bool,
    drop_if_exists: bool,
    table: String,
    tail: Vec<String>,
    insert: Option<InsertBatch>,
    rows: u64,
}

impl SqlDump {
    /// SQL の書き出し役を作り、先頭の文（MySQL は文字コード・SQL_MODE・外部キー検査、SQLite はトランザクション）を書く。
    ///
    /// 引数: `file` は出力先、`dialect` は DB の種類、`include_ddl` は CREATE 文を書くか、`drop_if_exists` は DROP 文を書くか。
    /// 戻り値: SQL の書き出し役。
    fn new(
        mut file: PendingFile,
        dialect: Dialect,
        include_ddl: bool,
        drop_if_exists: bool,
    ) -> AppResult<Self> {
        match dialect {
            Dialect::Mysql => {
                file.write_all(MYSQL_DUMP_HEADER.as_bytes())?;
                file.write_all(MYSQL_FOREIGN_KEYS_OFF.as_bytes())?;
            }
            Dialect::Sqlite => file.write_all(SQLITE_DUMP_HEADER.as_bytes())?,
        }
        Ok(Self {
            file,
            dialect,
            include_ddl,
            drop_if_exists,
            table: String::new(),
            tail: Vec::new(),
            insert: None,
            rows: 0,
        })
    }
}

impl RowWriter for SqlDump {
    /// INSERT 文の形を用意する。
    ///
    /// 引数: `columns` は列の情報。
    /// 戻り値: 成功時は `()`。
    fn begin(&mut self, columns: &[ColumnMeta]) -> AppResult<()> {
        self.insert = Some(InsertBatch::new(InsertFormat::new(
            self.dialect,
            &self.table,
            columns,
        )));
        Ok(())
    }

    /// 1 行を INSERT 文に足す（1 MiB を超えそうなところで文を区切って書き出す）。
    ///
    /// 引数: `cells` は行の値。
    /// 戻り値: 成功時は `()`。
    fn row(&mut self, cells: &[RawCell]) -> AppResult<()> {
        self.insert
            .as_mut()
            .ok_or_else(|| AppError::internal("列の情報を受け取る前に行が届きました"))?
            .push(&mut self.file, cells)?;
        self.rows += 1;
        Ok(())
    }
}

impl DumpSink for SqlDump {
    /// SQL ではビューの行を書かない（INSERT できないため）。
    ///
    /// 戻り値: 常に `false`。
    fn wants_view_rows(&self) -> bool {
        false
    }

    /// 構造を含める指定なら CREATE 文が要る。
    ///
    /// 戻り値: 要るなら `true`。
    fn wants_ddl(&self) -> bool {
        self.include_ddl
    }

    /// DROP 文（指定時）と CREATE 文の本体を書き、データの後に書くインデックス・トリガーを預かる。
    ///
    /// 引数: `object` はテーブル、`ddl` は CREATE 文。
    /// 戻り値: 成功時は `()`。
    fn begin_object(&mut self, object: &DumpObject, ddl: Option<&TableDdl>) -> AppResult<()> {
        self.table = object.name.clone();
        self.insert = None;
        self.tail.clear();
        if self.include_ddl {
            if self.drop_if_exists {
                writeln!(
                    self.file,
                    "DROP TABLE IF EXISTS {};",
                    quote_ident(self.dialect, &object.name)
                )?;
            }
            if let Some(ddl) = ddl {
                write_statement(&mut self.file, &ddl.head)?;
                self.tail = ddl.tail.clone();
            }
        }
        Ok(())
    }

    /// 残りの行の INSERT 文を書き、預かったインデックス・トリガーの CREATE 文を書く。
    ///
    /// 戻り値: 成功時は `()`。
    fn end_object(&mut self) -> AppResult<()> {
        if let Some(insert) = self.insert.as_mut() {
            insert.flush(&mut self.file)?;
        }
        self.file.write_all(b"\n")?;
        for statement in std::mem::take(&mut self.tail) {
            write_statement(&mut self.file, &statement)?;
        }
        Ok(())
    }

    /// DROP 文（指定時）・CREATE VIEW 文・ビューのトリガーを書く。構造を含めないときは何も書かない。
    ///
    /// 引数: `name` はビュー名、`ddl` は CREATE 文。
    /// 戻り値: 成功時は `()`。
    fn view_definition(&mut self, name: &str, ddl: &TableDdl) -> AppResult<()> {
        if !self.include_ddl {
            return Ok(());
        }
        if self.drop_if_exists {
            writeln!(
                self.file,
                "DROP VIEW IF EXISTS {};",
                quote_ident(self.dialect, name)
            )?;
        }
        write_statement(&mut self.file, &ddl.head)?;
        for statement in &ddl.tail {
            write_statement(&mut self.file, statement)?;
        }
        Ok(())
    }

    /// 末尾の文を書いて確定する。
    ///
    /// 戻り値: 書いた行数。
    fn finish(&mut self) -> AppResult<u64> {
        match self.dialect {
            Dialect::Mysql => {
                self.file.write_all(MYSQL_FOREIGN_KEYS_RESTORE.as_bytes())?;
                self.file.write_all(MYSQL_DUMP_FOOTER.as_bytes())?;
            }
            Dialect::Sqlite => self.file.write_all(SQLITE_DUMP_FOOTER.as_bytes())?,
        }
        self.file.commit()?;
        Ok(self.rows)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum JsonSection {
    Tables,
    Views,
}

struct JsonDump {
    file: PendingFile,
    section: JsonSection,
    objects_in_section: usize,
    format: Option<JsonRowFormat>,
    rows_in_object: u64,
    rows: u64,
}

impl JsonDump {
    /// JSON の書き出し役を作り、DB 名とテーブルの欄の始まりを書く。
    ///
    /// 引数: `file` は出力先、`database` は DB 名。
    /// 戻り値: JSON の書き出し役。
    fn new(mut file: PendingFile, database: &str) -> AppResult<Self> {
        write!(
            file,
            "{{\n  \"database\": {},\n  \"tables\": {{",
            serde_json::to_string(database)?
        )?;
        Ok(Self {
            file,
            section: JsonSection::Tables,
            objects_in_section: 0,
            format: None,
            rows_in_object: 0,
            rows: 0,
        })
    }

    /// 今の欄（tables か views）を閉じる。
    ///
    /// 戻り値: 成功時は `()`。
    fn close_section(&mut self) -> AppResult<()> {
        let closing: &[u8] = if self.objects_in_section == 0 {
            b"}"
        } else {
            b"\n  }"
        };
        self.file.write_all(closing)?;
        Ok(())
    }
}

impl RowWriter for JsonDump {
    /// 列名を JSON のキーにしておく。
    ///
    /// 引数: `columns` は列の情報。
    /// 戻り値: 成功時は `()`。
    fn begin(&mut self, columns: &[ColumnMeta]) -> AppResult<()> {
        self.format = Some(JsonRowFormat::new(columns)?);
        Ok(())
    }

    /// 1 行をオブジェクトとして書く。
    ///
    /// 引数: `cells` は行の値。
    /// 戻り値: 成功時は `()`。
    fn row(&mut self, cells: &[RawCell]) -> AppResult<()> {
        let object = self
            .format
            .as_ref()
            .ok_or_else(|| AppError::internal("列の情報を受け取る前に行が届きました"))?
            .object(cells)?;
        let separator = if self.rows_in_object == 0 {
            "\n      "
        } else {
            ",\n      "
        };
        self.file.write_all(separator.as_bytes())?;
        self.file.write_all(object.as_bytes())?;
        self.rows_in_object += 1;
        self.rows += 1;
        Ok(())
    }
}

impl DumpSink for JsonDump {
    /// JSON ではビューの行も書く。
    ///
    /// 戻り値: 常に `true`。
    fn wants_view_rows(&self) -> bool {
        true
    }

    /// JSON では CREATE 文を使わない。
    ///
    /// 戻り値: 常に `false`。
    fn wants_ddl(&self) -> bool {
        false
    }

    /// テーブル名（ビュー名）をキーにした配列を始める。最初のビューの手前で tables の欄を閉じ、views の欄を始める。
    ///
    /// 引数: `object` は対象、`_ddl` は使わない。
    /// 戻り値: 成功時は `()`。
    fn begin_object(&mut self, object: &DumpObject, _ddl: Option<&TableDdl>) -> AppResult<()> {
        if object.kind == TableKind::View && self.section == JsonSection::Tables {
            self.close_section()?;
            self.file.write_all(b",\n  \"views\": {")?;
            self.section = JsonSection::Views;
            self.objects_in_section = 0;
        }
        let separator = if self.objects_in_section == 0 {
            "\n    "
        } else {
            ",\n    "
        };
        write!(
            self.file,
            "{separator}{}: [",
            serde_json::to_string(&object.name)?
        )?;
        self.objects_in_section += 1;
        self.rows_in_object = 0;
        self.format = None;
        Ok(())
    }

    /// 配列を閉じる。
    ///
    /// 戻り値: 成功時は `()`。
    fn end_object(&mut self) -> AppResult<()> {
        let closing: &[u8] = if self.rows_in_object == 0 {
            b"]"
        } else {
            b"\n    ]"
        };
        self.file.write_all(closing)?;
        Ok(())
    }

    /// JSON ではビューの定義を書かない。
    ///
    /// 引数: `_name` と `_ddl` は使わない。
    /// 戻り値: 常に `()`。
    fn view_definition(&mut self, _name: &str, _ddl: &TableDdl) -> AppResult<()> {
        Ok(())
    }

    /// 欄を閉じて確定する。ビューがなくても `"views": {}` を書く。
    ///
    /// 戻り値: 書いた行数。
    fn finish(&mut self) -> AppResult<u64> {
        self.close_section()?;
        if self.section == JsonSection::Tables {
            self.file.write_all(b",\n  \"views\": {}")?;
        }
        self.file.write_all(b"\n}\n")?;
        self.file.commit()?;
        Ok(self.rows)
    }
}

struct ZipCsvDump {
    zip: Option<ZipWriter<PendingFile>>,
    used_names: HashSet<String>,
    csv: Option<csv::Writer<Vec<u8>>>,
    rows: u64,
}

impl ZipCsvDump {
    /// ZIP の書き出し役を作る。
    ///
    /// 引数: `file` は出力先。
    /// 戻り値: ZIP の書き出し役。
    fn new(file: PendingFile) -> Self {
        Self {
            zip: Some(ZipWriter::new(file)),
            used_names: HashSet::new(),
            csv: None,
            rows: 0,
        }
    }

    /// 書き込み中の ZIP を返す。
    ///
    /// 戻り値: ZIP。確定後ならエラー。
    fn zip(&mut self) -> AppResult<&mut ZipWriter<PendingFile>> {
        self.zip
            .as_mut()
            .ok_or_else(|| AppError::internal("書き出しはすでに終わっています"))
    }

    /// 書き込み中の CSV を返す。
    ///
    /// 戻り値: CSV の書き手。テーブルを始める前ならエラー。
    fn csv(&mut self) -> AppResult<&mut csv::Writer<Vec<u8>>> {
        self.csv
            .as_mut()
            .ok_or_else(|| AppError::internal("テーブルを始める前に行が届きました"))
    }

    /// テーブル名から、ZIP の中で重ならないファイル名を決める。大文字・小文字の違いだけの重複も避ける。
    ///
    /// 引数: `name` はテーブル名。
    /// 戻り値: `名前.csv`。
    fn entry_name(&mut self, name: &str) -> String {
        let stem = file_stem(name);
        let mut candidate = format!("{stem}.{CSV_EXTENSION}");
        let mut suffix = 2;
        while !self.used_names.insert(candidate.to_lowercase()) {
            candidate = format!("{stem}_{suffix}.{CSV_EXTENSION}");
            suffix += 1;
        }
        candidate
    }

    /// CSV にためた分を ZIP へ書き移す。
    ///
    /// 引数: `keep_open` は続けて同じテーブルを書くか。
    /// 戻り値: 成功時は `()`。
    fn flush_csv(&mut self, keep_open: bool) -> AppResult<()> {
        let Some(writer) = self.csv.take() else {
            return Ok(());
        };
        let bytes = writer
            .into_inner()
            .map_err(|err| AppError::from(err.into_error()))?;
        self.zip()?.write_all(&bytes)?;
        if keep_open {
            self.csv = Some(csv::Writer::from_writer(Vec::new()));
        }
        Ok(())
    }
}

impl RowWriter for ZipCsvDump {
    /// 見出しの行を書く。
    ///
    /// 引数: `columns` は列の情報。
    /// 戻り値: 成功時は `()`。
    fn begin(&mut self, columns: &[ColumnMeta]) -> AppResult<()> {
        let names: Vec<&str> = columns.iter().map(|c| c.name.as_str()).collect();
        self.csv()?.write_record(&names).map_err(csv_error)
    }

    /// 1 行を書く。一定量たまったら ZIP へ書き移す。
    ///
    /// 引数: `cells` は行の値。
    /// 戻り値: 成功時は `()`。
    fn row(&mut self, cells: &[RawCell]) -> AppResult<()> {
        let record = csv_fields(cells);
        let csv = self.csv()?;
        csv.write_record(&record).map_err(csv_error)?;
        let buffered = csv.get_ref().len();
        self.rows += 1;
        if buffered >= CSV_FLUSH_BYTES {
            self.flush_csv(true)?;
        }
        Ok(())
    }
}

impl DumpSink for ZipCsvDump {
    /// CSV ではビューの行も書く。
    ///
    /// 戻り値: 常に `true`。
    fn wants_view_rows(&self) -> bool {
        true
    }

    /// CSV では CREATE 文を使わない。
    ///
    /// 戻り値: 常に `false`。
    fn wants_ddl(&self) -> bool {
        false
    }

    /// テーブルごとの CSV を ZIP の中に作り、Excel で文字化けしないよう BOM を書く。
    ///
    /// 引数: `object` は対象、`_ddl` は使わない。
    /// 戻り値: 成功時は `()`。
    fn begin_object(&mut self, object: &DumpObject, _ddl: Option<&TableDdl>) -> AppResult<()> {
        let name = self.entry_name(&object.name);
        let options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .large_file(true);
        let zip = self.zip()?;
        zip.start_file(name, options).map_err(zip_error)?;
        zip.write_all(UTF8_BOM)?;
        self.csv = Some(csv::Writer::from_writer(Vec::new()));
        Ok(())
    }

    /// 残りの CSV を ZIP へ書き移す。
    ///
    /// 戻り値: 成功時は `()`。
    fn end_object(&mut self) -> AppResult<()> {
        self.flush_csv(false)
    }

    /// CSV ではビューの定義を書かない。
    ///
    /// 引数: `_name` と `_ddl` は使わない。
    /// 戻り値: 常に `()`。
    fn view_definition(&mut self, _name: &str, _ddl: &TableDdl) -> AppResult<()> {
        Ok(())
    }

    /// ZIP の目次を書いて確定する。
    ///
    /// 戻り値: 書いた行数。
    fn finish(&mut self) -> AppResult<u64> {
        let zip = self
            .zip
            .take()
            .ok_or_else(|| AppError::internal("書き出しはすでに終わっています"))?;
        let mut file = zip.finish().map_err(zip_error)?;
        file.commit()?;
        Ok(self.rows)
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::io::Read;

    use super::*;

    /// テスト用の列情報を作る。
    ///
    /// 戻り値: `id`（数値）と `name` の 2 列。
    fn columns() -> Vec<ColumnMeta> {
        vec![
            ColumnMeta {
                name: "id".into(),
                type_name: String::new(),
                numeric: true,
                binary: false,
                origin: None,
            },
            ColumnMeta {
                name: "name".into(),
                type_name: String::new(),
                numeric: false,
                binary: false,
                origin: None,
            },
        ]
    }

    /// テスト用の書き出しの指定を作る。
    ///
    /// 引数: `format` は形式、`path` は保存先、`include_ddl` は構造を含めるか、`drop_if_exists` は DROP 文を付けるか。
    /// 戻り値: 書き出しの指定。
    fn options(
        format: ExportFormat,
        path: &Path,
        include_ddl: bool,
        drop_if_exists: bool,
    ) -> DumpOptions {
        DumpOptions {
            format,
            path: path.display().to_string(),
            objects: Vec::new(),
            include_ddl,
            drop_if_exists,
            exclude_generated: true,
            export_id: "e1".into(),
        }
    }

    /// テーブル 2 つ（行あり・行なし）とビュー 1 つを書き出す。
    ///
    /// 引数: `sink` は書き出し役。
    /// 戻り値: 書いた行数。
    fn write_sample(sink: &mut dyn DumpSink) -> u64 {
        let items = DumpObject {
            name: "items".into(),
            kind: TableKind::Table,
        };
        let ddl = TableDdl {
            head: "CREATE TABLE items (id int, name text)".into(),
            tail: vec!["CREATE INDEX idx_items ON items(name)".into()],
        };
        sink.begin_object(&items, Some(&ddl)).unwrap();
        sink.begin(&columns()).unwrap();
        sink.row(&[RawCell::Text("1".into()), RawCell::Text("a".into())])
            .unwrap();
        sink.row(&[RawCell::Text("2".into()), RawCell::Null])
            .unwrap();
        sink.end_object().unwrap();

        let empty = DumpObject {
            name: "empty".into(),
            kind: TableKind::Table,
        };
        sink.begin_object(&empty, None).unwrap();
        sink.begin(&columns()).unwrap();
        sink.end_object().unwrap();

        let view = DumpObject {
            name: "v_items".into(),
            kind: TableKind::View,
        };
        if sink.wants_view_rows() {
            sink.begin_object(&view, None).unwrap();
            sink.begin(&columns()).unwrap();
            sink.row(&[RawCell::Text("1".into()), RawCell::Text("a".into())])
                .unwrap();
            sink.end_object().unwrap();
        }
        sink.view_definition(
            "v_items",
            &TableDdl {
                head: "CREATE VIEW v_items AS SELECT * FROM items".into(),
                tail: Vec::new(),
            },
        )
        .unwrap();
        sink.finish().unwrap()
    }

    /// MySQL の SQL では、外部キー検査を止め、DROP → CREATE → INSERT → インデックス → ビューの順に書くことを確かめる。
    #[test]
    fn mysql_sql_dump_order() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("db.sql");
        let mut sink = create_dump_sink(
            &options(ExportFormat::Sql, &path, true, true),
            Dialect::Mysql,
            "shop",
        )
        .unwrap();
        assert_eq!(write_sample(sink.as_mut()), 2);
        drop(sink);
        let text = fs::read_to_string(&path).unwrap();
        assert!(text.starts_with(MYSQL_DUMP_HEADER));
        assert!(text.ends_with(MYSQL_DUMP_FOOTER));
        let positions: Vec<usize> = [
            "FOREIGN_KEY_CHECKS=0",
            "DROP TABLE IF EXISTS `items`;",
            "CREATE TABLE items",
            "INSERT INTO `items` (`id`, `name`) VALUES (1, 'a'),\n(2, NULL);",
            "CREATE INDEX idx_items",
            "DROP TABLE IF EXISTS `empty`;",
            "DROP VIEW IF EXISTS `v_items`;",
            "CREATE VIEW v_items",
            "FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS",
        ]
        .iter()
        .map(|needle| {
            text.find(needle)
                .unwrap_or_else(|| panic!("{needle} がありません"))
        })
        .collect();
        assert!(positions.windows(2).all(|pair| pair[0] < pair[1]), "{text}");
    }

    /// 構造を含めないときは、DROP・CREATE・ビューの定義を書かないことを確かめる。
    #[test]
    fn sql_dump_without_ddl() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.sql");
        let mut sink = create_dump_sink(
            &options(ExportFormat::Sql, &path, false, true),
            Dialect::Sqlite,
            "main",
        )
        .unwrap();
        write_sample(sink.as_mut());
        drop(sink);
        let text = fs::read_to_string(&path).unwrap();
        assert!(text.starts_with(SQLITE_DUMP_HEADER));
        assert!(text.ends_with(SQLITE_DUMP_FOOTER));
        assert!(text.contains("INSERT INTO \"items\""));
        for absent in ["DROP", "CREATE"] {
            assert!(!text.contains(absent), "{absent} が含まれています: {text}");
        }
    }

    /// JSON では tables と views に分けて書き、読み直せることを確かめる。
    #[test]
    fn json_dump_is_valid() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("db.json");
        let mut sink = create_dump_sink(
            &options(ExportFormat::Json, &path, false, false),
            Dialect::Mysql,
            "shop",
        )
        .unwrap();
        assert_eq!(write_sample(sink.as_mut()), 3);
        drop(sink);
        let parsed: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(
            parsed,
            serde_json::json!({
                "database": "shop",
                "tables": {
                    "items": [{"id": 1, "name": "a"}, {"id": 2, "name": null}],
                    "empty": []
                },
                "views": {"v_items": [{"id": 1, "name": "a"}]}
            })
        );
    }

    /// ビューがないときも、views を空のオブジェクトとして書くことを確かめる。
    #[test]
    fn json_dump_without_views() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.json");
        let mut sink = create_dump_sink(
            &options(ExportFormat::Json, &path, false, false),
            Dialect::Sqlite,
            "main",
        )
        .unwrap();
        sink.finish().unwrap();
        drop(sink);
        let parsed: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(
            parsed,
            serde_json::json!({"database": "main", "tables": {}, "views": {}})
        );
    }

    /// ZIP の中にテーブルごとの CSV（BOM 付き）を作り、名前の重なりを避けることを確かめる。
    #[test]
    fn zip_dump_has_one_csv_per_object() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("db.zip");
        let mut sink = create_dump_sink(
            &options(ExportFormat::Csv, &path, false, false),
            Dialect::Mysql,
            "shop",
        )
        .unwrap();
        for name in ["Users", "users"] {
            sink.begin_object(
                &DumpObject {
                    name: name.into(),
                    kind: TableKind::Table,
                },
                None,
            )
            .unwrap();
            sink.begin(&columns()).unwrap();
            for index in 0..5_000 {
                sink.row(&[
                    RawCell::Text(index.to_string()),
                    RawCell::Text("a,b".into()),
                ])
                .unwrap();
            }
            sink.end_object().unwrap();
        }
        assert_eq!(sink.finish().unwrap(), 10_000);
        drop(sink);

        let mut archive = zip::ZipArchive::new(fs::File::open(&path).unwrap()).unwrap();
        let names: Vec<String> = archive
            .file_names()
            .map(|name| name.unwrap().into_owned())
            .collect();
        assert_eq!(names, vec!["Users.csv", "users_2.csv"]);
        let mut text = String::new();
        archive
            .by_name("users_2.csv")
            .unwrap()
            .read_to_string(&mut text)
            .unwrap();
        assert!(text.starts_with("\u{feff}id,name\n0,\"a,b\"\n"));
        assert_eq!(text.lines().count(), 5_001);
    }

    /// ファイル名に使えない文字と Windows の予約名を避けることを確かめる。
    #[test]
    fn file_stems_are_safe() {
        assert_eq!(file_stem("a/b\\c:d*e?f\"g<h>i|j"), "a_b_c_d_e_f_g_h_i_j");
        assert_eq!(file_stem("name. "), "name");
        assert_eq!(file_stem("..."), "_");
        assert_eq!(file_stem("con"), "_con");
        assert_eq!(file_stem("line\nbreak"), "line_break");
        assert_eq!(file_stem("注文"), "注文");
    }

    /// ビュー定義から DEFINER だけを除き、本体には触れないことを確かめる。
    #[test]
    fn strips_definer() {
        assert_eq!(
            strip_definer(
                "CREATE ALGORITHM=UNDEFINED DEFINER=`root`@`%` SQL SECURITY DEFINER VIEW `v` AS select 1 AS `DEFINER=x`"
            ),
            "CREATE ALGORITHM=UNDEFINED SQL SECURITY DEFINER VIEW `v` AS select 1 AS `DEFINER=x`"
        );
        assert_eq!(
            strip_definer("CREATE DEFINER=`a``b`@`h` VIEW `v` AS select 1"),
            "CREATE VIEW `v` AS select 1"
        );
        assert_eq!(
            strip_definer("CREATE DEFINER=CURRENT_USER VIEW `v` AS select 1"),
            "CREATE VIEW `v` AS select 1"
        );
        assert_eq!(
            strip_definer("CREATE VIEW v AS SELECT 1"),
            "CREATE VIEW v AS SELECT 1"
        );
    }

    /// 参照されるビューを先に並べ、循環があっても全部を返すことを確かめる。
    #[test]
    fn orders_views_by_dependency() {
        let view = |name: &str, body: &str| {
            (
                name.to_owned(),
                TableDdl {
                    head: format!("CREATE VIEW `{name}` AS {body}"),
                    tail: Vec::new(),
                },
            )
        };
        let names = |views: Vec<(String, TableDdl)>| -> Vec<String> {
            views.into_iter().map(|(name, _)| name).collect()
        };
        let ordered = ordered_views(
            Dialect::Mysql,
            vec![
                view("a", "select * from `c`"),
                view("b", "select * from `t`"),
                view("c", "select * from `b`"),
            ],
        );
        assert_eq!(names(ordered), vec!["b", "c", "a"]);
        let cyclic = ordered_views(
            Dialect::Mysql,
            vec![
                view("x", "select * from `y`"),
                view("y", "select * from `x`"),
            ],
        );
        assert_eq!(names(cyclic), vec!["x", "y"]);
        let sqlite = ordered_views(
            Dialect::Sqlite,
            vec![view("a", "select * from `b`"), view("b", "select 1")],
        );
        assert_eq!(names(sqlite), vec!["a", "b"]);
    }

    /// 生成列を除く指定と、書ける列がない場合のエラーを確かめる。
    #[test]
    fn selects_columns() {
        let columns = vec![("id".to_owned(), false), ("total".to_owned(), true)];
        assert_eq!(
            select_columns(Dialect::Mysql, "t", &columns, true).unwrap(),
            "`id`"
        );
        assert_eq!(
            select_columns(Dialect::Sqlite, "t", &columns, false).unwrap(),
            "\"id\", \"total\""
        );
        let only_generated = vec![("total".to_owned(), true)];
        assert!(select_columns(Dialect::Mysql, "t", &only_generated, true).is_err());
    }

    /// 中止を求めたら行の受け取りを止め、既存のファイルを残すことを確かめる。
    #[test]
    fn cancel_keeps_existing_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("keep.sql");
        fs::write(&path, "original").unwrap();
        let control = DumpControl::default();
        let mut sink = create_dump_sink(
            &options(ExportFormat::Sql, &path, true, false),
            Dialect::Sqlite,
            "main",
        )
        .unwrap();
        sink.begin_object(
            &DumpObject {
                name: "t".into(),
                kind: TableKind::Table,
            },
            None,
        )
        .unwrap();
        let mut writer = Cancellable::new(sink.as_mut(), &control);
        writer.begin(&columns()).unwrap();
        writer
            .row(&[RawCell::Text("1".into()), RawCell::Null])
            .unwrap();
        control.cancel();
        let err = writer
            .row(&[RawCell::Text("2".into()), RawCell::Null])
            .unwrap_err();
        assert_eq!(err.kind, ErrorKind::Cancelled);
        drop(sink);
        assert_eq!(fs::read_to_string(&path).unwrap(), "original");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    /// 実行中の書き出しを登録・検索でき、終わると一覧から外れることを確かめる。
    #[test]
    fn registry_tracks_running_exports() {
        let registry = DumpRegistry::default();
        let registration = registry.register("e1", "s1").unwrap();
        assert!(registry.register("e1", "s1").is_err());
        let (session, control) = registry.get("e1").unwrap();
        assert_eq!(session, "s1");
        control.cancel();
        assert!(registration.control().check().is_err());
        drop(registration);
        assert!(registry.get("e1").is_none());
        assert!(registry.register(" ", "s1").is_err());
    }
}
