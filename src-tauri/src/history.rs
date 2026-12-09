use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};

const MAX_HISTORY_PER_CONNECTION: i64 = 5_000;
const MAX_LIST_LIMIT: u32 = 1_000;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub id: i64,
    pub connection_id: String,
    pub sql: String,
    pub executed_at: i64,
    pub elapsed_ms: i64,
    pub success: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SavedQuery {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub connection_id: Option<String>,
    pub name: String,
    pub sql: String,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewHistoryEntry {
    pub sql: String,
    pub elapsed_ms: u64,
    pub success: bool,
}

pub struct HistoryStore {
    conn: Mutex<Connection>,
}

/// 現在時刻を UNIX 時刻のミリ秒で返す。
///
/// 戻り値: ミリ秒。
fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

impl HistoryStore {
    /// 履歴用の SQLite を開き、テーブルがなければ作る。
    ///
    /// 引数: `path` はファイルの場所。
    /// 戻り値: 履歴ストア。
    pub fn open(path: &Path) -> AppResult<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(path)?;
        Self::init(conn)
    }

    /// メモリ上の履歴ストアを作る。履歴ファイルを開けないときでも起動を続けるために使う（終了すると消える）。
    ///
    /// 戻り値: 履歴ストア。
    pub fn open_in_memory() -> AppResult<Self> {
        Self::init(Connection::open_in_memory()?)
    }

    /// テーブルを用意する。
    ///
    /// 引数: `conn` は接続。
    /// 戻り値: 履歴ストア。
    fn init(conn: Connection) -> AppResult<Self> {
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             CREATE TABLE IF NOT EXISTS history (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               connection_id TEXT NOT NULL,
               sql TEXT NOT NULL,
               executed_at INTEGER NOT NULL,
               elapsed_ms INTEGER NOT NULL,
               success INTEGER NOT NULL
             );
             CREATE INDEX IF NOT EXISTS idx_history_connection ON history(connection_id, executed_at DESC);
             CREATE TABLE IF NOT EXISTS saved_queries (
               id TEXT PRIMARY KEY,
               connection_id TEXT,
               name TEXT NOT NULL,
               sql TEXT NOT NULL,
               updated_at INTEGER NOT NULL
             );",
        )?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    /// 実行した SQL をまとめて 1 つのトランザクションで記録し、接続ごとの上限を超えた古い履歴を消す。
    ///
    /// 引数: `connection_id` は接続定義の ID、`entries` は実行した SQL・実行時間・成否。
    /// 戻り値: 成功時は `()`。
    pub fn record_batch(&self, connection_id: &str, entries: &[NewHistoryEntry]) -> AppResult<()> {
        if entries.is_empty() {
            return Ok(());
        }
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        {
            let mut insert = tx.prepare(
                "INSERT INTO history (connection_id, sql, executed_at, elapsed_ms, success) VALUES (?1, ?2, ?3, ?4, ?5)",
            )?;
            let executed_at = now_ms();
            for entry in entries {
                insert.execute(params![
                    connection_id,
                    entry.sql,
                    executed_at,
                    i64::try_from(entry.elapsed_ms).unwrap_or(i64::MAX),
                    entry.success
                ])?;
            }
        }
        tx.execute(
            "DELETE FROM history WHERE connection_id = ?1 AND id NOT IN (
               SELECT id FROM history WHERE connection_id = ?1 ORDER BY id DESC LIMIT ?2)",
            params![connection_id, MAX_HISTORY_PER_CONNECTION],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// 接続の履歴を新しい順に返す。
    ///
    /// 引数: `connection_id` は接続定義の ID、`search` は SQL に含まれる文字列、`limit` は件数の上限。
    /// 戻り値: 履歴の一覧。
    pub fn list(
        &self,
        connection_id: &str,
        search: Option<&str>,
        limit: u32,
    ) -> AppResult<Vec<HistoryEntry>> {
        let limit = limit.clamp(1, MAX_LIST_LIMIT);
        let pattern = search.map(str::trim).filter(|s| !s.is_empty()).map(|s| {
            format!(
                "%{}%",
                s.replace('\\', "\\\\")
                    .replace('%', "\\%")
                    .replace('_', "\\_")
            )
        });
        let conn = self.lock();
        let mut stmt = conn.prepare(
            "SELECT id, connection_id, sql, executed_at, elapsed_ms, success FROM history
             WHERE connection_id = ?1 AND (?2 IS NULL OR sql LIKE ?2 ESCAPE '\\')
             ORDER BY id DESC LIMIT ?3",
        )?;
        let entries = stmt
            .query_map(params![connection_id, pattern, limit], |row| {
                Ok(HistoryEntry {
                    id: row.get(0)?,
                    connection_id: row.get(1)?,
                    sql: row.get(2)?,
                    executed_at: row.get(3)?,
                    elapsed_ms: row.get(4)?,
                    success: row.get(5)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(entries)
    }

    /// 履歴を消す。接続を指定しなければすべて消す。
    ///
    /// 引数: `connection_id` は対象の接続定義の ID。
    /// 戻り値: 消した件数。
    pub fn clear(&self, connection_id: Option<&str>) -> AppResult<u64> {
        let conn = self.lock();
        let removed = match connection_id {
            Some(id) => conn.execute("DELETE FROM history WHERE connection_id = ?1", [id])?,
            None => conn.execute("DELETE FROM history", [])?,
        };
        Ok(removed as u64)
    }

    /// 接続で使える保存クエリ（その接続のものと、全接続共通のもの）を返す。
    ///
    /// 引数: `connection_id` は接続定義の ID。
    /// 戻り値: 保存クエリの一覧（名前順）。
    pub fn saved_list(&self, connection_id: &str) -> AppResult<Vec<SavedQuery>> {
        let conn = self.lock();
        let mut stmt = conn.prepare(
            "SELECT id, connection_id, name, sql, updated_at FROM saved_queries
             WHERE connection_id IS NULL OR connection_id = ?1 ORDER BY name COLLATE NOCASE",
        )?;
        let queries = stmt
            .query_map([connection_id], |row| {
                Ok(SavedQuery {
                    id: row.get(0)?,
                    connection_id: row.get(1)?,
                    name: row.get(2)?,
                    sql: row.get(3)?,
                    updated_at: row.get(4)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(queries)
    }

    /// 保存クエリを追加または更新する。
    ///
    /// 引数: `query` は保存するクエリ。ID が空なら新しい ID を振る。
    /// 戻り値: 保存したクエリ。
    pub fn saved_upsert(&self, mut query: SavedQuery) -> AppResult<SavedQuery> {
        if query.name.trim().is_empty() {
            return Err(AppError::invalid("名前を入力してください"));
        }
        if query.sql.trim().is_empty() {
            return Err(AppError::invalid("SQL が空です"));
        }
        if query.id.is_empty() {
            query.id = uuid::Uuid::new_v4().to_string();
        }
        query.updated_at = now_ms();
        let conn = self.lock();
        conn.execute(
            "INSERT INTO saved_queries (id, connection_id, name, sql, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(id) DO UPDATE SET connection_id = excluded.connection_id, name = excluded.name,
               sql = excluded.sql, updated_at = excluded.updated_at",
            params![query.id, query.connection_id, query.name, query.sql, query.updated_at],
        )?;
        Ok(query)
    }

    /// 保存クエリを消す。
    ///
    /// 引数: `id` は保存クエリの ID。
    /// 戻り値: 成功時は `()`。
    pub fn saved_delete(&self, id: &str) -> AppResult<()> {
        let conn = self.lock();
        let exists: Option<String> = conn
            .query_row("SELECT id FROM saved_queries WHERE id = ?1", [id], |row| {
                row.get(0)
            })
            .optional()?;
        if exists.is_none() {
            return Err(AppError::not_found("保存クエリが見つかりません"));
        }
        conn.execute("DELETE FROM saved_queries WHERE id = ?1", [id])?;
        Ok(())
    }

    /// 接続定義を消すときに、その接続の履歴と保存クエリも消す。
    ///
    /// 引数: `connection_id` は接続定義の ID。
    /// 戻り値: 成功時は `()`。
    pub fn forget_connection(&self, connection_id: &str) -> AppResult<()> {
        let conn = self.lock();
        conn.execute(
            "DELETE FROM history WHERE connection_id = ?1",
            [connection_id],
        )?;
        conn.execute(
            "DELETE FROM saved_queries WHERE connection_id = ?1",
            [connection_id],
        )?;
        Ok(())
    }

    /// 接続のロックを取る。
    ///
    /// 戻り値: 接続へのガード。
    fn lock(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|p| p.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 記録用の履歴を作る。
    ///
    /// 引数: `sql` は SQL、`elapsed_ms` は実行時間、`success` は成否。
    /// 戻り値: 記録する履歴。
    fn entry(sql: &str, elapsed_ms: u64, success: bool) -> NewHistoryEntry {
        NewHistoryEntry {
            sql: sql.into(),
            elapsed_ms,
            success,
        }
    }

    /// メモリ上の履歴ストアを作る。
    ///
    /// 戻り値: 履歴ストア。
    fn store() -> HistoryStore {
        HistoryStore::init(Connection::open_in_memory().unwrap()).unwrap()
    }

    /// 記録・検索・消去を確かめる。LIKE の特殊文字は文字どおりに検索する。
    #[test]
    fn records_and_searches() {
        let store = store();
        store
            .record_batch("a", &[entry("SELECT 1", 3, true)])
            .unwrap();
        store
            .record_batch(
                "a",
                &[entry("SELECT * FROM users WHERE name LIKE '50%'", 5, false)],
            )
            .unwrap();
        store
            .record_batch("b", &[entry("SELECT 2", 1, true)])
            .unwrap();
        let all = store.list("a", None, 100).unwrap();
        assert_eq!(all.len(), 2);
        assert!(all[0].sql.contains("users"));
        assert!(!all[0].success);
        assert_eq!(store.list("a", Some("50%"), 100).unwrap().len(), 1);
        assert_eq!(store.list("a", Some("_"), 100).unwrap().len(), 0);
        assert_eq!(store.clear(Some("a")).unwrap(), 2);
        assert_eq!(store.list("b", None, 100).unwrap().len(), 1);
        assert_eq!(store.clear(None).unwrap(), 1);
    }

    /// 保存クエリの追加・更新・共通クエリの表示・削除を確かめる。
    #[test]
    fn saved_queries() {
        let store = store();
        let saved = store
            .saved_upsert(SavedQuery {
                id: String::new(),
                connection_id: Some("a".into()),
                name: "users".into(),
                sql: "SELECT * FROM users".into(),
                updated_at: 0,
            })
            .unwrap();
        store
            .saved_upsert(SavedQuery {
                id: String::new(),
                connection_id: None,
                name: "Version".into(),
                sql: "SELECT VERSION()".into(),
                updated_at: 0,
            })
            .unwrap();
        let mut renamed = saved.clone();
        renamed.name = "all users".into();
        store.saved_upsert(renamed).unwrap();
        let names: Vec<_> = store
            .saved_list("a")
            .unwrap()
            .into_iter()
            .map(|q| q.name)
            .collect();
        assert_eq!(names, vec!["all users", "Version"]);
        assert_eq!(store.saved_list("b").unwrap().len(), 1);
        store.saved_delete(&saved.id).unwrap();
        assert!(store.saved_delete(&saved.id).is_err());
        assert!(
            store
                .saved_upsert(SavedQuery {
                    id: String::new(),
                    connection_id: None,
                    name: " ".into(),
                    sql: "x".into(),
                    updated_at: 0
                })
                .is_err()
        );
    }
}
