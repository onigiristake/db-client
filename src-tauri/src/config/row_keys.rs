use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};

use serde::{Deserialize, Serialize};

use super::write_atomic;
use crate::error::{AppError, AppResult};

pub const MAX_ROW_KEY_COLUMNS: usize = 64;
const MAX_NAME_CHARS: usize = 256;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RowKey {
    pub connection_id: String,
    pub database: String,
    pub table: String,
    pub columns: Vec<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RowKeyFile {
    #[serde(default)]
    row_keys: Vec<RowKey>,
}

/// 主キー（または NOT NULL のユニークキー）のないテーブルで、行を特定するのに使う列を、接続・DB・テーブルごとに保存する。
/// 設定（settings.json）とは別のファイルに置き、設定画面の保存で上書きされないようにする。
pub struct RowKeyStore {
    path: PathBuf,
    keys: Mutex<Vec<RowKey>>,
    read_only_reason: Option<String>,
}

impl RowKeyStore {
    /// ファイルを読み込む。ファイルがなければ空で始める。
    ///
    /// 引数: `path` はファイルの場所。
    /// 戻り値: 読み込んだストア。
    pub fn load(path: PathBuf) -> AppResult<Self> {
        let file: RowKeyFile = if path.exists() {
            serde_json::from_str(&fs::read_to_string(&path)?)?
        } else {
            RowKeyFile::default()
        };
        Ok(Self {
            path,
            keys: Mutex::new(file.row_keys),
            read_only_reason: None,
        })
    }

    /// ファイルを読み込めなかったときに、空で保存できない状態のストアを作る。
    ///
    /// 引数: `path` はファイルの場所、`reason` は読み込めなかった理由。
    /// 戻り値: 保存できないストア。
    pub fn read_only(path: PathBuf, reason: String) -> Self {
        Self {
            path,
            keys: Mutex::new(Vec::new()),
            read_only_reason: Some(reason),
        }
    }

    /// 保存してある一覧を返す。
    ///
    /// 戻り値: 一覧の複製。
    pub fn list(&self) -> Vec<RowKey> {
        self.lock().clone()
    }

    /// テーブルの行を特定する列を返す。
    ///
    /// 引数: `connection_id` は接続定義の ID、`database` は DB 名、`table` はテーブル名。
    /// 戻り値: 保存してあれば列名の並び。
    pub fn get(&self, connection_id: &str, database: &str, table: &str) -> Option<Vec<String>> {
        self.lock()
            .iter()
            .find(|key| key.matches(connection_id, database, table))
            .map(|key| key.columns.clone())
    }

    /// テーブルの行を特定する列を保存する。列が空なら、そのテーブルの保存を取り除く。
    ///
    /// 引数: `connection_id` は接続定義の ID、`database` は DB 名、`table` はテーブル名、`columns` は列名の並び。
    /// 戻り値: 保存した後の一覧。
    pub fn set(
        &self,
        connection_id: &str,
        database: &str,
        table: &str,
        columns: Vec<String>,
    ) -> AppResult<Vec<RowKey>> {
        validate_name(database, "DB 名")?;
        validate_name(table, "テーブル名")?;
        if !columns.is_empty() {
            validate_columns(&columns)?;
        }
        let mut keys = self.lock();
        let mut next: Vec<RowKey> = keys
            .iter()
            .filter(|key| !key.matches(connection_id, database, table))
            .cloned()
            .collect();
        if !columns.is_empty() {
            next.push(RowKey {
                connection_id: connection_id.to_owned(),
                database: database.to_owned(),
                table: table.to_owned(),
                columns,
            });
        }
        self.write(&next)?;
        *keys = next.clone();
        Ok(next)
    }

    /// 接続定義を消すときに、その接続の保存をすべて取り除く。取り除くものがなければ書き込まない。
    ///
    /// 引数: `connection_id` は接続定義の ID。
    /// 戻り値: 成功時は `()`。
    pub fn forget_connection(&self, connection_id: &str) -> AppResult<()> {
        let mut keys = self.lock();
        if !keys.iter().any(|key| key.connection_id == connection_id) {
            return Ok(());
        }
        let next: Vec<RowKey> = keys
            .iter()
            .filter(|key| key.connection_id != connection_id)
            .cloned()
            .collect();
        self.write(&next)?;
        *keys = next;
        Ok(())
    }

    /// 一覧をファイルに書く。読み込めなかったファイルには書かない。
    ///
    /// 引数: `keys` は書く一覧。
    /// 戻り値: 成功時は `()`。
    fn write(&self, keys: &[RowKey]) -> AppResult<()> {
        if let Some(reason) = &self.read_only_reason {
            return Err(AppError::config(format!(
                "行を特定する列の保存ファイルを読み込めなかったため保存できません（{reason}）"
            )));
        }
        let file = RowKeyFile {
            row_keys: keys.to_vec(),
        };
        write_atomic(&self.path, &serde_json::to_vec_pretty(&file)?)
    }

    /// 一覧のロックを取る。ほかのスレッドが途中で止まっていても中身を使う。
    ///
    /// 戻り値: ロックした一覧。
    fn lock(&self) -> MutexGuard<'_, Vec<RowKey>> {
        self.keys
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl RowKey {
    /// 接続・DB・テーブルが一致するかを返す。
    ///
    /// 引数: `connection_id` は接続定義の ID、`database` は DB 名、`table` はテーブル名。
    /// 戻り値: 一致すれば `true`。
    fn matches(&self, connection_id: &str, database: &str, table: &str) -> bool {
        self.connection_id == connection_id && self.database == database && self.table == table
    }
}

/// DB 名・テーブル名・列名の形を確かめる。
///
/// 引数: `name` は名前、`label` はエラーに出す項目名。
/// 戻り値: 空でなく、上限以下の長さなら `()`。
fn validate_name(name: &str, label: &str) -> AppResult<()> {
    if name.is_empty() || name.chars().count() > MAX_NAME_CHARS {
        return Err(AppError::invalid(format!(
            "{label}は 1〜{MAX_NAME_CHARS} 文字にしてください"
        )));
    }
    Ok(())
}

/// 行を特定する列の並びを確かめる。
///
/// 引数: `columns` は列名の並び。
/// 戻り値: 1〜上限個で、名前の形が正しく、重なりがなければ `()`。
fn validate_columns(columns: &[String]) -> AppResult<()> {
    if columns.len() > MAX_ROW_KEY_COLUMNS {
        return Err(AppError::invalid(format!(
            "行を特定する列は {MAX_ROW_KEY_COLUMNS} 個までにしてください"
        )));
    }
    let mut seen = HashSet::new();
    for column in columns {
        validate_name(column, "列名")?;
        if !seen.insert(column.as_str()) {
            return Err(AppError::invalid(format!(
                "行を特定する列に {column} が重なっています"
            )));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::ErrorKind;

    /// 文字列の並びを作る。
    ///
    /// 引数: `names` は名前。
    /// 戻り値: 所有する文字列の並び。
    fn names(names: &[&str]) -> Vec<String> {
        names.iter().map(|name| (*name).to_owned()).collect()
    }

    /// 保存した列を読み直せ、空で保存すると取り除かれることを確かめる。
    #[test]
    fn saves_reloads_and_removes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("row_keys.json");
        let store = RowKeyStore::load(path.clone()).unwrap();
        assert!(store.list().is_empty());

        store
            .set("c1", "shop", "history", names(&["order_id", "version"]))
            .unwrap();
        store.set("c1", "shop", "logs", names(&["id"])).unwrap();
        store
            .set("c1", "shop", "history", names(&["order_id"]))
            .unwrap();

        let reloaded = RowKeyStore::load(path.clone()).unwrap();
        assert_eq!(
            reloaded.get("c1", "shop", "history"),
            Some(names(&["order_id"]))
        );
        assert_eq!(reloaded.get("c1", "shop", "logs"), Some(names(&["id"])));
        assert_eq!(reloaded.get("c2", "shop", "history"), None);

        reloaded.set("c1", "shop", "logs", Vec::new()).unwrap();
        assert_eq!(
            RowKeyStore::load(path).unwrap().get("c1", "shop", "logs"),
            None
        );
    }

    /// 接続を消すと、その接続の保存だけが取り除かれることを確かめる。
    #[test]
    fn forgets_connection() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("row_keys.json");
        let store = RowKeyStore::load(path.clone()).unwrap();
        store.set("c1", "shop", "a", names(&["x"])).unwrap();
        store.set("c2", "shop", "a", names(&["y"])).unwrap();
        store.forget_connection("c1").unwrap();
        let reloaded = RowKeyStore::load(path).unwrap();
        assert_eq!(reloaded.get("c1", "shop", "a"), None);
        assert_eq!(reloaded.get("c2", "shop", "a"), Some(names(&["y"])));
    }

    /// 読み込めなかったファイルには書かず、取り除くものがなければ接続の削除を妨げないことを確かめる。
    #[test]
    fn read_only_store_refuses_writes() {
        let dir = tempfile::tempdir().unwrap();
        let store = RowKeyStore::read_only(dir.path().join("row_keys.json"), "壊れている".into());
        assert_eq!(
            store
                .set("c1", "shop", "a", names(&["x"]))
                .unwrap_err()
                .kind,
            ErrorKind::Config
        );
        assert!(store.forget_connection("c1").is_ok());
    }

    /// 列の数・重なり・名前の形を確かめることを確かめる。
    #[test]
    fn validates_columns() {
        let dir = tempfile::tempdir().unwrap();
        let store = RowKeyStore::load(dir.path().join("row_keys.json")).unwrap();
        let too_many: Vec<String> = (0..=MAX_ROW_KEY_COLUMNS).map(|i| format!("c{i}")).collect();
        for bad in [names(&["a", "a"]), names(&[""]), too_many] {
            assert_eq!(
                store.set("c1", "shop", "t", bad.clone()).unwrap_err().kind,
                ErrorKind::Invalid,
                "{bad:?}"
            );
        }
        assert!(store.set("c1", "", "t", names(&["a"])).is_err());
        assert!(store.set("c1", "shop", "", names(&["a"])).is_err());
        assert!(store.list().is_empty());
    }
}
