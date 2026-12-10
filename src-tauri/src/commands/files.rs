use std::fs;
use std::path::Path;

use serde::Serialize;

use crate::error::{AppError, AppResult};

const SQL_EXTENSION: &str = "sql";
const UTF8_BOM: char = '\u{feff}';

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlFile {
    pub name: String,
    pub sql: String,
}

/// ドロップされた SQL ファイルを読む。
///
/// 引数: `path` はファイルの場所。
/// 戻り値: ファイル名と中身。`.sql` でない・UTF-8 で読めない場合は `Invalid`。
#[tauri::command]
pub async fn sql_file_read(path: String) -> AppResult<SqlFile> {
    tokio::task::spawn_blocking(move || read_sql_file(Path::new(&path))).await?
}

/// SQL ファイルを読む。拡張子が `.sql`（大文字小文字は問わない）の UTF-8 のファイルだけを読み、先頭の BOM は除く。
///
/// 引数: `path` はファイルの場所。
/// 戻り値: ファイル名と中身。条件に合わなければ `Invalid`、読めなければ入出力のエラー。
fn read_sql_file(path: &Path) -> AppResult<SqlFile> {
    let is_sql = path
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case(SQL_EXTENSION));
    if !is_sql {
        return Err(AppError::invalid("SQL ファイル（.sql）だけを開けます"));
    }
    let text = String::from_utf8(fs::read(path)?)
        .map_err(|_| AppError::invalid("UTF-8 で保存したファイルだけを開けます"))?;
    let sql = match text.strip_prefix(UTF8_BOM) {
        Some(rest) => rest.to_owned(),
        None => text,
    };
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    Ok(SqlFile { name, sql })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `.sql` の UTF-8 のファイルを、ファイル名と中身で読めることと、先頭の BOM を除くことを確かめる。
    #[test]
    fn reads_sql_files_and_strips_bom() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("select.SQL");
        fs::write(&path, "\u{feff}SELECT 1;").unwrap();

        let file = read_sql_file(&path).unwrap();
        assert_eq!(file.name, "select.SQL");
        assert_eq!(file.sql, "SELECT 1;");
    }

    /// `.sql` でない・UTF-8 で読めないファイルを拒否することを確かめる。
    #[test]
    fn rejects_other_files() {
        let dir = tempfile::tempdir().unwrap();
        let text = dir.path().join("note.txt");
        fs::write(&text, "SELECT 1;").unwrap();
        let binary = dir.path().join("binary.sql");
        fs::write(&binary, [0xff, 0xfe, 0x00]).unwrap();

        for path in [text, binary, dir.path().join("missing.sql")] {
            assert!(read_sql_file(&path).is_err(), "{path:?}");
        }
    }
}
