use std::fs::{self, File};
use std::io::{self, BufWriter, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::ident::{Dialect, quote_ident, sql_literal};
use super::value::{RawCell, hex_encode};
use super::{ColumnMeta, TableDdl};
use crate::error::{AppError, AppResult, ErrorKind};

pub(super) const UTF8_BOM: &[u8] = b"\xEF\xBB\xBF";
const PARTIAL_SUFFIX: &str = ".partial";
pub(super) const MYSQL_DUMP_HEADER: &str = "/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='NO_AUTO_VALUE_ON_ZERO' */;\n/*!40101 SET NAMES utf8mb4 */;\n\n";
pub(super) const MYSQL_DUMP_FOOTER: &str = "\n/*!40101 SET SQL_MODE=@OLD_SQL_MODE */;\n";
const BYTES_PER_MIB: usize = 1024 * 1024;
const MAX_INSERT_STATEMENT_BYTES: usize = BYTES_PER_MIB;
const VALUES_SEPARATOR: &str = ",\n";
const STATEMENT_END: &str = ";";

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ExportFormat {
    Csv,
    Json,
    Sql,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportOptions {
    pub format: ExportFormat,
    pub path: String,
    #[serde(default)]
    pub table_name: Option<String>,
    #[serde(default)]
    pub include_ddl: bool,
    #[serde(default)]
    pub exclude_generated: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportSummary {
    pub rows: u64,
    pub path: String,
}

pub trait RowWriter: Send {
    /// 列の情報を受け取り、見出しなどを書く。
    ///
    /// 引数: `columns` は列の情報。
    /// 戻り値: 成功時は `()`。
    fn begin(&mut self, columns: &[ColumnMeta]) -> AppResult<()>;

    /// 1 行を書く。
    ///
    /// 引数: `cells` は行の値。
    /// 戻り値: 成功時は `()`。
    fn row(&mut self, cells: &[RawCell]) -> AppResult<()>;
}

pub trait RowSink: RowWriter {
    /// 終わりの処理をして、保存先のファイルを置き換える。
    ///
    /// 戻り値: 書いた行数。
    fn finish(&mut self) -> AppResult<u64>;
}

pub(super) struct PendingFile {
    writer: Option<BufWriter<File>>,
    temp: PathBuf,
    target: PathBuf,
}

impl PendingFile {
    /// 保存先と同じフォルダに一時ファイルを作る。`commit` したときだけ保存先を置き換え、
    /// 確定せずに破棄したときは一時ファイルを消して、既存の保存先には触れない。
    ///
    /// 引数: `target` は最終的な保存先。
    /// 戻り値: 書き込み先。
    pub(super) fn create(target: &Path) -> AppResult<Self> {
        let file_name = target
            .file_name()
            .ok_or_else(|| AppError::invalid("保存先のファイル名を指定してください"))?
            .to_string_lossy()
            .into_owned();
        let temp = target.with_file_name(format!(".{file_name}{PARTIAL_SUFFIX}"));
        let writer = BufWriter::new(File::create(&temp)?);
        Ok(Self {
            writer: Some(writer),
            temp,
            target: target.to_path_buf(),
        })
    }

    /// 書き込みを確定し、一時ファイルで保存先を置き換える。失敗したら一時ファイルを消す。
    ///
    /// 戻り値: 成功時は `()`。
    pub(super) fn commit(&mut self) -> AppResult<()> {
        let writer = self
            .writer
            .take()
            .ok_or_else(|| AppError::internal("書き出しはすでに終わっています"))?;
        let result = writer
            .into_inner()
            .map_err(|err| AppError::from(err.into_error()))
            .and_then(|file| Ok(file.sync_all()?))
            .and_then(|()| Ok(fs::rename(&self.temp, &self.target)?));
        if result.is_err() {
            remove_temp(&self.temp);
        }
        result
    }

    /// 書き込み中のバッファを返す。
    ///
    /// 戻り値: バッファ。確定後ならエラー。
    fn writer(&mut self) -> io::Result<&mut BufWriter<File>> {
        self.writer
            .as_mut()
            .ok_or_else(|| io::Error::other("書き出しはすでに終わっています"))
    }
}

impl Write for PendingFile {
    /// 一時ファイルへ書き込む。
    ///
    /// 引数: `buf` は書き込むバイト列。
    /// 戻り値: 書き込んだバイト数。
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.writer()?.write(buf)
    }

    /// バッファを一時ファイルへ書き出す。
    ///
    /// 戻り値: 成功時は `()`。
    fn flush(&mut self) -> io::Result<()> {
        self.writer()?.flush()
    }
}

impl Seek for PendingFile {
    /// 一時ファイルの書き込み位置を動かす（ZIP の書き出しで使う）。
    ///
    /// 引数: `pos` は移動先。
    /// 戻り値: 移動後の位置。
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        self.writer()?.seek(pos)
    }
}

impl Drop for PendingFile {
    /// 確定していなければ一時ファイルを消す。
    fn drop(&mut self) {
        if let Some(writer) = self.writer.take() {
            drop(writer);
            remove_temp(&self.temp);
        }
    }
}

/// 一時ファイルを消す。消せなくても元の保存先は無事なので、ログに残すだけにする。
///
/// 引数: `path` は一時ファイル。
fn remove_temp(path: &Path) {
    if let Err(err) = fs::remove_file(path)
        && err.kind() != io::ErrorKind::NotFound
    {
        tracing::warn!("一時ファイルを消せません（{}）: {err}", path.display());
    }
}

/// 形式に合わせた書き出し役を作る。
///
/// 引数: `options` は形式と保存先、`dialect` は SQL 形式で使う DB の種類、`default_table` は INSERT 文のテーブル名の既定値、
/// `ddl` は SQL 形式で書く CREATE 文（本体はデータの前、インデックス・トリガーはデータの後）。
/// 戻り値: 書き出し役。
pub fn create_sink(
    options: &ExportOptions,
    dialect: Dialect,
    default_table: &str,
    ddl: Option<TableDdl>,
) -> AppResult<Box<dyn RowSink>> {
    if options.path.trim().is_empty() {
        return Err(AppError::invalid("保存先を指定してください"));
    }
    let file = PendingFile::create(Path::new(&options.path))?;
    Ok(match options.format {
        ExportFormat::Csv => Box::new(CsvSink::new(file)?),
        ExportFormat::Json => Box::new(JsonSink::new(file)),
        ExportFormat::Sql => {
            let table = options
                .table_name
                .as_deref()
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .unwrap_or(default_table)
                .to_owned();
            Box::new(SqlSink::new(file, dialect, table, ddl))
        }
    })
}

/// 1 行を CSV の欄にする。NULL は空欄、バイナリは `0x` 付きの 16 進にする。
///
/// 引数: `cells` は行の値。
/// 戻り値: 欄の並び。
pub(super) fn csv_fields(cells: &[RawCell]) -> Vec<String> {
    cells
        .iter()
        .map(|cell| match cell {
            RawCell::Null => String::new(),
            RawCell::Text(text) => text.clone(),
            RawCell::Binary(bytes) => binary_text(bytes),
        })
        .collect()
}

/// 1 行を、列の順を保った JSON のオブジェクトにする形。同じ名前の列は区別し、精度を落とさない数値だけを数値にする。
pub(super) struct JsonRowFormat {
    columns: Vec<(String, bool)>,
}

impl JsonRowFormat {
    /// 列名を JSON のキーにしておく。
    ///
    /// 引数: `columns` は列の情報。
    /// 戻り値: 行の形。
    pub(super) fn new(columns: &[ColumnMeta]) -> AppResult<Self> {
        let names: Vec<&str> = columns.iter().map(|c| c.name.as_str()).collect();
        let columns = unique_names(&names)
            .into_iter()
            .zip(columns)
            .map(|(name, column)| Ok((serde_json::to_string(&name)?, column.numeric)))
            .collect::<AppResult<Vec<_>>>()?;
        Ok(Self { columns })
    }

    /// 1 行を JSON のオブジェクトの文字列にする。
    ///
    /// 引数: `cells` は行の値。
    /// 戻り値: `{...}` の文字列。
    pub(super) fn object(&self, cells: &[RawCell]) -> AppResult<String> {
        let mut line = String::from("{");
        for (index, ((key, numeric), cell)) in self.columns.iter().zip(cells).enumerate() {
            if index > 0 {
                line.push(',');
            }
            line.push_str(key);
            line.push(':');
            let value = match cell {
                RawCell::Null => "null".to_owned(),
                RawCell::Text(text) => match json_number(text).filter(|_| *numeric) {
                    Some(number) => number,
                    None => serde_json::to_string(text)?,
                },
                RawCell::Binary(bytes) => serde_json::to_string(&binary_text(bytes))?,
            };
            line.push_str(&value);
        }
        line.push('}');
        Ok(line)
    }
}

/// INSERT 文の形（テーブル名と列名の前半と、1 行分の値の組の作り方）。
pub(super) struct InsertFormat {
    dialect: Dialect,
    prefix: String,
    numeric: Vec<bool>,
}

impl InsertFormat {
    /// INSERT 文の前半（テーブル名と列名、`VALUES` まで）を組み立てておく。
    ///
    /// 引数: `dialect` は DB の種類、`table` は INSERT 先のテーブル名、`columns` は列の情報。
    /// 戻り値: INSERT 文の形。
    pub(super) fn new(dialect: Dialect, table: &str, columns: &[ColumnMeta]) -> Self {
        let names: Vec<String> = columns
            .iter()
            .map(|c| quote_ident(dialect, &c.name))
            .collect();
        Self {
            dialect,
            prefix: format!(
                "INSERT INTO {} ({}) VALUES",
                quote_ident(dialect, table),
                names.join(", ")
            ),
            numeric: columns.iter().map(|c| c.numeric).collect(),
        }
    }

    /// 1 行を値の組（`(値, 値, …)`）にする。
    ///
    /// 引数: `cells` は行の値。
    /// 戻り値: 値の組。
    fn tuple(&self, cells: &[RawCell]) -> String {
        let values: Vec<String> = cells
            .iter()
            .enumerate()
            .map(|(index, cell)| {
                sql_literal(
                    self.dialect,
                    cell,
                    self.numeric.get(index).copied().unwrap_or(false),
                )
            })
            .collect();
        format!("({})", values.join(", "))
    }
}

/// 行をためて、複数の行を 1 つの INSERT 文（`VALUES (…), (…), …;`）にまとめて書き出す役。
/// mysqldump と同じく、次の行を足すと 1 文が上限（1 MiB）を超える場合は、そこで文を区切る。
/// 1 行だけで上限を超える場合は、その行だけで 1 文にする。値の組は 2 行目から改行して並べる。
pub(super) struct InsertBatch {
    format: InsertFormat,
    max_bytes: usize,
    statement: String,
    rows: usize,
}

impl InsertBatch {
    /// INSERT 文のまとめ役を作る。
    ///
    /// 引数: `format` は INSERT 文の形。
    /// 戻り値: まとめ役。
    pub(super) fn new(format: InsertFormat) -> Self {
        Self::with_max_bytes(format, MAX_INSERT_STATEMENT_BYTES)
    }

    /// 1 文の大きさの上限を指定して、INSERT 文のまとめ役を作る。
    ///
    /// 引数: `format` は INSERT 文の形、`max_bytes` は 1 文の大きさの上限（バイト）。
    /// 戻り値: まとめ役。
    fn with_max_bytes(format: InsertFormat, max_bytes: usize) -> Self {
        Self {
            format,
            max_bytes,
            statement: String::new(),
            rows: 0,
        }
    }

    /// 1 行を足す。足すと上限を超える場合は、先にためている行を 1 文として書き出す。
    ///
    /// 引数: `writer` は出力先、`cells` は行の値。
    /// 戻り値: 成功時は `()`。
    pub(super) fn push(&mut self, writer: &mut impl Write, cells: &[RawCell]) -> AppResult<()> {
        let tuple = self.format.tuple(cells);
        let next_len =
            self.statement.len() + VALUES_SEPARATOR.len() + tuple.len() + STATEMENT_END.len();
        if self.rows > 0 && next_len > self.max_bytes {
            self.flush(writer)?;
        }
        if self.rows == 0 {
            self.statement.push_str(&self.format.prefix);
            self.statement.push(' ');
        } else {
            self.statement.push_str(VALUES_SEPARATOR);
        }
        self.statement.push_str(&tuple);
        self.rows += 1;
        Ok(())
    }

    /// ためている行を 1 つの INSERT 文として書き出す。ためている行がなければ何もしない。
    ///
    /// 引数: `writer` は出力先。
    /// 戻り値: 成功時は `()`。
    pub(super) fn flush(&mut self, writer: &mut impl Write) -> AppResult<()> {
        if self.rows == 0 {
            return Ok(());
        }
        writeln!(writer, "{}{STATEMENT_END}", self.statement)?;
        self.statement.clear();
        self.rows = 0;
        Ok(())
    }
}

/// CSV・JSON で使うバイナリの表記（`0x` 付き 16 進）を返す。
///
/// 引数: `bytes` はバイト列。
/// 戻り値: `0x...` の文字列。
fn binary_text(bytes: &[u8]) -> String {
    format!("0x{}", hex_encode(bytes))
}

/// 同じ名前の列に `_2`、`_3` … を付けて区別する（JSON のキーが重ならないようにする）。
///
/// 引数: `names` は列名。
/// 戻り値: 重複のない列名。
fn unique_names(names: &[&str]) -> Vec<String> {
    let mut used: Vec<String> = Vec::with_capacity(names.len());
    for name in names {
        let mut candidate = (*name).to_owned();
        let mut suffix = 2;
        while used.contains(&candidate) {
            candidate = format!("{name}_{suffix}");
            suffix += 1;
        }
        used.push(candidate);
    }
    used
}

/// 値を、精度を落とさずに書ける場合だけ JSON の数値にする。整数と、浮動小数点で表して元の文字列に戻るものが対象。
///
/// 引数: `text` は値の文字列。
/// 戻り値: JSON の数値の表記。数値にできなければ `None`。
fn json_number(text: &str) -> Option<String> {
    if let Ok(value) = text.parse::<i64>() {
        return Some(value.to_string());
    }
    if let Ok(value) = text.parse::<u64>() {
        return Some(value.to_string());
    }
    let value = text.parse::<f64>().ok().filter(|v| v.is_finite())?;
    (value.to_string() == text).then(|| text.to_owned())
}

/// CSV ライブラリのエラーを変換する。
///
/// 引数: `err` は元のエラー。
/// 戻り値: 種類が `Io` のエラー。
pub(super) fn csv_error(err: csv::Error) -> AppError {
    AppError::new(ErrorKind::Io, format!("CSV を書き込めません: {err}"))
}

struct CsvSink {
    writer: Option<csv::Writer<PendingFile>>,
    rows: u64,
}

impl CsvSink {
    /// Excel で文字化けしないよう BOM を付けて書き始める。
    ///
    /// 引数: `file` は出力先。
    /// 戻り値: CSV の書き出し役。
    fn new(mut file: PendingFile) -> AppResult<Self> {
        file.write_all(UTF8_BOM)?;
        Ok(Self {
            writer: Some(csv::Writer::from_writer(file)),
            rows: 0,
        })
    }

    /// CSV の書き手を返す。
    ///
    /// 戻り値: 書き手。書き出しを終えていればエラー。
    fn writer(&mut self) -> AppResult<&mut csv::Writer<PendingFile>> {
        self.writer
            .as_mut()
            .ok_or_else(|| AppError::internal("書き出しはすでに終わっています"))
    }
}

impl RowWriter for CsvSink {
    /// 見出しの行を書く。
    ///
    /// 引数: `columns` は列の情報。
    /// 戻り値: 成功時は `()`。
    fn begin(&mut self, columns: &[ColumnMeta]) -> AppResult<()> {
        let names: Vec<&str> = columns.iter().map(|c| c.name.as_str()).collect();
        self.writer()?.write_record(&names).map_err(csv_error)
    }

    /// 1 行を書く。NULL は空欄、バイナリは `0x` 付きの 16 進にする。
    ///
    /// 引数: `cells` は行の値。
    /// 戻り値: 成功時は `()`。
    fn row(&mut self, cells: &[RawCell]) -> AppResult<()> {
        let record = csv_fields(cells);
        self.writer()?.write_record(&record).map_err(csv_error)?;
        self.rows += 1;
        Ok(())
    }
}

impl RowSink for CsvSink {
    /// 書き込みを確定する。
    ///
    /// 戻り値: 書いた行数。
    fn finish(&mut self) -> AppResult<u64> {
        let writer = self
            .writer
            .take()
            .ok_or_else(|| AppError::internal("書き出しはすでに終わっています"))?;
        let mut file = writer
            .into_inner()
            .map_err(|err| AppError::from(err.into_error()))?;
        file.commit()?;
        Ok(self.rows)
    }
}

struct JsonSink {
    file: PendingFile,
    format: Option<JsonRowFormat>,
    rows: u64,
}

impl JsonSink {
    /// JSON の書き出し役を作る。
    ///
    /// 引数: `file` は出力先。
    /// 戻り値: JSON の書き出し役。
    fn new(file: PendingFile) -> Self {
        Self {
            file,
            format: None,
            rows: 0,
        }
    }
}

impl RowWriter for JsonSink {
    /// 配列の始まりを書き、列名を JSON のキーにしておく。同じ名前の列は区別する。
    ///
    /// 引数: `columns` は列の情報。
    /// 戻り値: 成功時は `()`。
    fn begin(&mut self, columns: &[ColumnMeta]) -> AppResult<()> {
        self.format = Some(JsonRowFormat::new(columns)?);
        self.file.write_all(b"[")?;
        Ok(())
    }

    /// 1 行を、列の順を保ったオブジェクトとして書く。
    ///
    /// 引数: `cells` は行の値。
    /// 戻り値: 成功時は `()`。
    fn row(&mut self, cells: &[RawCell]) -> AppResult<()> {
        let object = self
            .format
            .as_ref()
            .ok_or_else(|| AppError::internal("列の情報を受け取る前に行が届きました"))?
            .object(cells)?;
        let separator = if self.rows == 0 { "\n  " } else { ",\n  " };
        self.file.write_all(separator.as_bytes())?;
        self.file.write_all(object.as_bytes())?;
        self.rows += 1;
        Ok(())
    }
}

impl RowSink for JsonSink {
    /// 配列を閉じて書き込みを確定する。
    ///
    /// 戻り値: 書いた行数。
    fn finish(&mut self) -> AppResult<u64> {
        self.file
            .write_all(if self.rows == 0 { b"]\n" } else { b"\n]\n" })?;
        self.file.commit()?;
        Ok(self.rows)
    }
}

struct SqlSink {
    file: PendingFile,
    dialect: Dialect,
    table: String,
    ddl: Option<TableDdl>,
    insert: Option<InsertBatch>,
    rows: u64,
}

impl SqlSink {
    /// INSERT 文の書き出し役を作る。
    ///
    /// 引数: `file` は出力先、`dialect` は DB の種類、`table` は INSERT 先のテーブル名、`ddl` は CREATE 文。
    /// 戻り値: SQL の書き出し役。
    fn new(file: PendingFile, dialect: Dialect, table: String, ddl: Option<TableDdl>) -> Self {
        Self {
            file,
            dialect,
            table,
            ddl,
            insert: None,
            rows: 0,
        }
    }
}

/// CREATE 文の末尾の `;` をそろえて 1 文として書く。
///
/// 引数: `writer` は出力先、`statement` は CREATE 文。
/// 戻り値: 成功時は `()`。
pub(super) fn write_statement(writer: &mut impl Write, statement: &str) -> AppResult<()> {
    writeln!(writer, "{};\n", statement.trim_end().trim_end_matches(';'))?;
    Ok(())
}

impl RowWriter for SqlSink {
    /// MySQL では文字コードと SQL_MODE をそろえる文を書き、CREATE 文の本体を書く。
    ///
    /// 引数: `columns` は列の情報。
    /// 戻り値: 成功時は `()`。
    fn begin(&mut self, columns: &[ColumnMeta]) -> AppResult<()> {
        if self.dialect == Dialect::Mysql {
            self.file.write_all(MYSQL_DUMP_HEADER.as_bytes())?;
        }
        if let Some(ddl) = &self.ddl {
            write_statement(&mut self.file, &ddl.head)?;
        }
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

impl RowSink for SqlSink {
    /// 残りの行の INSERT 文を書き、インデックス・トリガーの CREATE 文をデータの後に書き、書き込みを確定する。
    ///
    /// 戻り値: 書いた行数。
    fn finish(&mut self) -> AppResult<u64> {
        if let Some(insert) = self.insert.as_mut() {
            insert.flush(&mut self.file)?;
        }
        if let Some(ddl) = self.ddl.take()
            && !ddl.tail.is_empty()
        {
            self.file.write_all(b"\n")?;
            for statement in &ddl.tail {
                write_statement(&mut self.file, statement)?;
            }
        }
        if self.dialect == Dialect::Mysql {
            self.file.write_all(MYSQL_DUMP_FOOTER.as_bytes())?;
        }
        self.file.commit()?;
        Ok(self.rows)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// テスト用の列情報を作る。
    ///
    /// 戻り値: `id`（数値）・`name`・`data`・`price`（数値）の 4 列。
    fn columns() -> Vec<ColumnMeta> {
        let column = |name: &str, numeric: bool, binary: bool| ColumnMeta {
            name: name.into(),
            type_name: String::new(),
            numeric,
            binary,
            origin: None,
        };
        vec![
            column("id", true, false),
            column("name", false, false),
            column("data", false, true),
            column("price", true, false),
        ]
    }

    /// テスト用の 2 行を返す。
    ///
    /// 戻り値: 改行・引用符・NULL・バイナリ・桁の多い小数を含む行。
    fn rows() -> Vec<Vec<RawCell>> {
        vec![
            vec![
                RawCell::Text("1".into()),
                RawCell::Text("a,\"b\"\nc".into()),
                RawCell::Binary(vec![1, 2]),
                RawCell::Text("123456789012345678.12".into()),
            ],
            vec![
                RawCell::Text("2".into()),
                RawCell::Null,
                RawCell::Null,
                RawCell::Text("0.5".into()),
            ],
        ]
    }

    /// 書き出し役にすべての行を流し、ファイルの中身を返す。
    ///
    /// 引数: `format` は形式、`dialect` は DB の種類、`ddl` は CREATE 文。
    /// 戻り値: 書き出したファイルの中身と行数。
    fn export(format: ExportFormat, dialect: Dialect, ddl: Option<TableDdl>) -> (String, u64) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("out");
        let options = ExportOptions {
            format,
            path: path.display().to_string(),
            table_name: None,
            include_ddl: ddl.is_some(),
            exclude_generated: None,
        };
        let mut sink = create_sink(&options, dialect, "items", ddl).unwrap();
        sink.begin(&columns()).unwrap();
        for row in rows() {
            sink.row(&row).unwrap();
        }
        let count = sink.finish().unwrap();
        drop(sink);
        let leftovers = fs::read_dir(dir.path()).unwrap().count();
        assert_eq!(leftovers, 1, "一時ファイルが残っています");
        (fs::read_to_string(path).unwrap(), count)
    }

    /// CSV のエスケープと BOM を確かめる。
    #[test]
    fn writes_csv() {
        let (text, count) = export(ExportFormat::Csv, Dialect::Mysql, None);
        assert_eq!(count, 2);
        assert_eq!(
            text,
            "\u{feff}id,name,data,price\n1,\"a,\"\"b\"\"\nc\",0x0102,123456789012345678.12\n2,,,0.5\n"
        );
    }

    /// JSON で列の順を保ち、精度を落とす数値は文字列のままにすることを確かめる。
    #[test]
    fn writes_json() {
        let (text, _) = export(ExportFormat::Json, Dialect::Sqlite, None);
        assert!(text.contains(
            r#"{"id":1,"name":"a,\"b\"\nc","data":"0x0102","price":"123456789012345678.12"}"#
        ));
        assert!(text.contains(r#"{"id":2,"name":null,"data":null,"price":0.5}"#));
        let parsed: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(parsed.as_array().unwrap().len(), 2);
    }

    /// 同じ名前の列を区別して書くことを確かめる。
    #[test]
    fn json_keeps_duplicate_columns() {
        assert_eq!(
            unique_names(&["id", "id", "id_2", "x"]),
            vec!["id", "id_2", "id_2_2", "x"]
        );
    }

    /// 精度を落とさない数値だけを JSON の数値にすることを確かめる。
    #[test]
    fn json_numbers_are_exact() {
        assert_eq!(json_number("42").as_deref(), Some("42"));
        assert_eq!(
            json_number("18446744073709551615").as_deref(),
            Some("18446744073709551615")
        );
        assert_eq!(json_number("0.5").as_deref(), Some("0.5"));
        assert_eq!(json_number("1.50"), None);
        assert_eq!(json_number("123456789012345678.12"), None);
        assert_eq!(json_number("abc"), None);
    }

    /// SQL 形式で、本体の CREATE 文 → INSERT 文 → インデックス・トリガーの順に書くことを確かめる。
    #[test]
    fn writes_sql_in_dump_order() {
        let ddl = TableDdl {
            head: "CREATE TABLE \"items\" (\"id\" int);".into(),
            tail: vec!["CREATE INDEX idx ON items(id)".into()],
        };
        let (text, _) = export(ExportFormat::Sql, Dialect::Sqlite, Some(ddl));
        let create = text.find("CREATE TABLE").unwrap();
        let insert = text.find("INSERT INTO").unwrap();
        let index = text.find("CREATE INDEX").unwrap();
        assert!(create < insert && insert < index);
        assert!(text.contains(
            "INSERT INTO \"items\" (\"id\", \"name\", \"data\", \"price\") VALUES (1, 'a,\"b\"\nc', X'0102', 123456789012345678.12),\n(2, NULL, NULL, 0.5);"
        ));
        assert_eq!(text.matches("INSERT INTO").count(), 1);
    }

    /// 行を 1 つの INSERT 文にまとめ、大きさの上限を超えそうなところで文を区切り、
    /// 1 行だけで上限を超える行は単独の文にすることを確かめる。
    #[test]
    fn batches_rows_into_insert_statements() {
        let format = || {
            InsertFormat::new(
                Dialect::Mysql,
                "t",
                &[ColumnMeta {
                    name: "v".into(),
                    type_name: String::new(),
                    numeric: false,
                    binary: false,
                    origin: None,
                }],
            )
        };
        let row = |text: &str| vec![RawCell::Text(text.into())];
        let written = |values: &[&str], batch: &mut InsertBatch| {
            let mut out = Vec::new();
            for value in values {
                batch.push(&mut out, &row(value)).unwrap();
            }
            batch.flush(&mut out).unwrap();
            batch.flush(&mut out).unwrap();
            String::from_utf8(out).unwrap()
        };

        assert_eq!(
            written(&["a", "b", "c"], &mut InsertBatch::new(format())),
            "INSERT INTO `t` (`v`) VALUES ('a'),\n('b'),\n('c');\n"
        );

        let two_rows = "INSERT INTO `t` (`v`) VALUES ('a'),\n('b');".len();
        let large = "x".repeat(two_rows);
        assert_eq!(
            written(
                &["a", "b", "c", &large],
                &mut InsertBatch::with_max_bytes(format(), two_rows)
            ),
            format!(
                "INSERT INTO `t` (`v`) VALUES ('a'),\n('b');\nINSERT INTO `t` (`v`) VALUES ('c');\nINSERT INTO `t` (`v`) VALUES ('{large}');\n"
            )
        );
        assert_eq!(written(&[], &mut InsertBatch::new(format())), "");
    }

    /// MySQL の SQL 形式では、文字コードと SQL_MODE をそろえる文で前後を囲むことを確かめる。
    #[test]
    fn mysql_dump_sets_session() {
        let (text, _) = export(ExportFormat::Sql, Dialect::Mysql, None);
        assert!(text.starts_with(MYSQL_DUMP_HEADER));
        assert!(text.ends_with(MYSQL_DUMP_FOOTER));
        assert!(text.contains("'a,\"b\"\\nc'"));
    }

    /// 行がない場合でも正しい JSON になることを確かめる。
    #[test]
    fn empty_json_is_valid() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("empty.json");
        let options = ExportOptions {
            format: ExportFormat::Json,
            path: path.display().to_string(),
            table_name: None,
            include_ddl: false,
            exclude_generated: None,
        };
        let mut sink = create_sink(&options, Dialect::Mysql, "t", None).unwrap();
        sink.begin(&columns()).unwrap();
        assert_eq!(sink.finish().unwrap(), 0);
        drop(sink);
        let parsed: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap();
        assert_eq!(parsed, serde_json::json!([]));
    }

    /// 途中で失敗した（確定せずに破棄した）場合は、既存のファイルを残し、一時ファイルも消すことを確かめる。
    #[test]
    fn failed_export_keeps_existing_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("keep.csv");
        fs::write(&path, "original").unwrap();
        let options = ExportOptions {
            format: ExportFormat::Csv,
            path: path.display().to_string(),
            table_name: None,
            include_ddl: false,
            exclude_generated: None,
        };
        let mut sink = create_sink(&options, Dialect::Mysql, "t", None).unwrap();
        sink.begin(&columns()).unwrap();
        sink.row(&rows()[0]).unwrap();
        drop(sink);
        assert_eq!(fs::read_to_string(&path).unwrap(), "original");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}
