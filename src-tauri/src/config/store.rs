use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use super::model::{ConnectionProfile, validate_group};
use super::write_atomic;
use crate::error::{AppError, AppResult};

const FILE_VERSION: u32 = 1;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionPlacement {
    pub id: String,
    #[serde(default)]
    pub group: Option<String>,
}

#[derive(Deserialize)]
struct FileHeader {
    version: u32,
}

#[derive(Serialize, Deserialize)]
struct ConnectionsFile {
    version: u32,
    connections: Vec<ConnectionProfile>,
}

pub struct ConnectionStore {
    path: PathBuf,
    connections: Mutex<Vec<ConnectionProfile>>,
    read_only_reason: Option<String>,
}

impl ConnectionStore {
    /// 接続定義のファイルを読み込む。ファイルがなければ空の一覧で始める。
    ///
    /// 引数: `path` は接続定義ファイルの場所。
    /// 戻り値: 読み込んだストア。
    pub fn load(path: PathBuf) -> AppResult<Self> {
        let connections = if path.exists() {
            let text = fs::read_to_string(&path)?;
            let header: FileHeader = serde_json::from_str(&text)?;
            if header.version > FILE_VERSION {
                return Err(AppError::config(format!(
                    "接続定義ファイルの形式（version {}）に対応していません。アプリを更新してください",
                    header.version
                )));
            }
            let file: ConnectionsFile = serde_json::from_str(&text)?;
            file.connections
        } else {
            Vec::new()
        };
        Ok(Self {
            path,
            connections: Mutex::new(connections),
            read_only_reason: None,
        })
    }

    /// ファイルを読み込めなかったときに、空の一覧で保存できない状態のストアを作る。
    /// 読めなかったファイルを上書きして接続定義を失わないようにするため。
    ///
    /// 引数: `path` は接続定義ファイルの場所、`reason` は読み込めなかった理由。
    /// 戻り値: 保存できないストア。
    pub fn read_only(path: PathBuf, reason: String) -> Self {
        Self {
            path,
            connections: Mutex::new(Vec::new()),
            read_only_reason: Some(reason),
        }
    }

    /// 保存済みの接続定義をすべて返す。
    ///
    /// 戻り値: 接続定義の一覧（保存順）。
    pub fn list(&self) -> Vec<ConnectionProfile> {
        self.lock().clone()
    }

    /// ID を指定して接続定義を返す。
    ///
    /// 引数: `id` は接続定義の ID。
    /// 戻り値: 見つかった接続定義。なければ `NotFound`。
    pub fn get(&self, id: &str) -> AppResult<ConnectionProfile> {
        self.lock()
            .iter()
            .find(|profile| profile.id == id)
            .cloned()
            .ok_or_else(|| AppError::not_found("接続定義が見つかりません"))
    }

    /// 接続定義を追加または更新して保存する。
    ///
    /// 引数: `profile` は保存する接続定義。ID が空なら新しい ID を振る。
    /// 戻り値: 保存した接続定義。
    pub fn upsert(&self, mut profile: ConnectionProfile) -> AppResult<ConnectionProfile> {
        profile.validate()?;
        if profile.id.trim().is_empty() {
            profile.id = uuid::Uuid::new_v4().to_string();
        }
        let mut connections = self.lock();
        let mut next = connections.clone();
        match next.iter_mut().find(|existing| existing.id == profile.id) {
            Some(existing) => *existing = profile.clone(),
            None => next.push(profile.clone()),
        }
        self.persist(&next)?;
        *connections = next;
        Ok(profile)
    }

    /// 接続定義を削除して保存する。
    ///
    /// 引数: `id` は削除する接続定義の ID。
    /// 戻り値: 成功時は `()`。
    pub fn delete(&self, id: &str) -> AppResult<()> {
        let mut connections = self.lock();
        let next: Vec<_> = connections
            .iter()
            .filter(|profile| profile.id != id)
            .cloned()
            .collect();
        if next.len() == connections.len() {
            return Err(AppError::not_found("接続定義が見つかりません"));
        }
        self.persist(&next)?;
        *connections = next;
        Ok(())
    }

    /// 接続定義を指定した順に並べ、それぞれのグループを付け直して、1 回の書き込みでまとめて保存する。
    ///
    /// 引数: `placements` は新しい順の ID とグループ。今ある接続定義の ID を過不足・重複なくすべて含む必要がある。
    /// 戻り値: 成功時は `()`。ID が今の一覧と合わない・グループ名が正しくない場合は `Invalid` で、何も変えない。
    pub fn arrange(&self, placements: &[ConnectionPlacement]) -> AppResult<()> {
        for placement in placements {
            validate_group(placement.group.as_deref())?;
        }
        let mut connections = self.lock();
        let mismatch = || AppError::invalid("接続の一覧が変わったため並べ替えられません");
        if placements.len() != connections.len() {
            return Err(mismatch());
        }
        let mut remaining = connections.clone();
        let mut next = Vec::with_capacity(placements.len());
        for placement in placements {
            let index = remaining
                .iter()
                .position(|profile| profile.id == placement.id)
                .ok_or_else(mismatch)?;
            let mut profile = remaining.swap_remove(index);
            profile.group = placement.group.clone();
            next.push(profile);
        }
        self.persist(&next)?;
        *connections = next;
        Ok(())
    }

    /// 一覧をファイルへ書き出す。
    ///
    /// 引数: `connections` は書き出す一覧。
    /// 戻り値: 成功時は `()`。
    fn persist(&self, connections: &[ConnectionProfile]) -> AppResult<()> {
        if let Some(reason) = &self.read_only_reason {
            return Err(AppError::config(format!(
                "接続定義ファイルを読み込めなかったため保存できません（{reason}）"
            )));
        }
        let file = ConnectionsFile {
            version: FILE_VERSION,
            connections: connections.to_vec(),
        };
        let json = serde_json::to_vec_pretty(&file)?;
        write_atomic(&self.path, &json)
    }

    /// 一覧のロックを取る。ロックが壊れていても中身を使い続ける。
    ///
    /// 戻り値: 一覧へのガード。
    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<ConnectionProfile>> {
        self.connections
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::model::{Driver, SslMode};

    /// テスト用の SQLite 接続定義を作る。
    ///
    /// 引数: `name` は接続名。
    /// 戻り値: ID が空の接続定義。
    fn sqlite_profile(name: &str) -> ConnectionProfile {
        ConnectionProfile {
            id: String::new(),
            name: name.into(),
            driver: Driver::Sqlite,
            host: String::new(),
            port: 0,
            username: String::new(),
            database: None,
            save_password: false,
            ssl_mode: SslMode::Disabled,
            sqlite_path: Some("/tmp/test.db".into()),
            ssh_hops: vec![],
            theme_id: "dark".into(),
            theme_color: None,
            appearance: None,
            group: None,
            access_profile_id: None,
        }
    }

    /// テスト用の並べ方を作る。
    ///
    /// 引数: `id` は接続定義の ID、`group` はグループ名。
    /// 戻り値: 並べ方の 1 件。
    fn place(id: &str, group: Option<&str>) -> ConnectionPlacement {
        ConnectionPlacement {
            id: id.to_owned(),
            group: group.map(str::to_owned),
        }
    }

    /// 追加・更新・削除がファイルに反映され、読み直しても同じ内容になることを確かめる。
    #[test]
    fn upsert_and_delete_persist() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("connections.json");
        let store = ConnectionStore::load(path.clone()).unwrap();
        assert!(store.list().is_empty());

        let saved = store.upsert(sqlite_profile("a")).unwrap();
        assert!(!saved.id.is_empty());
        let mut renamed = saved.clone();
        renamed.name = "renamed".into();
        store.upsert(renamed).unwrap();
        store.upsert(sqlite_profile("b")).unwrap();

        let reloaded = ConnectionStore::load(path.clone()).unwrap();
        let names: Vec<_> = reloaded.list().into_iter().map(|p| p.name).collect();
        assert_eq!(names, vec!["renamed", "b"]);

        reloaded.delete(&saved.id).unwrap();
        assert!(reloaded.get(&saved.id).is_err());
        assert!(reloaded.delete(&saved.id).is_err());
        assert_eq!(ConnectionStore::load(path).unwrap().list().len(), 1);
    }

    /// 新しい版のファイルは、知らない値を含んでいても壊れたファイルではなく「対応していない版」として扱うことを確かめる。
    #[test]
    fn newer_version_is_not_treated_as_corrupt() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("c.json");
        fs::write(
            &path,
            r#"{"version": 2, "connections": [{"id": "x", "name": "pg", "driver": "postgres"}]}"#,
        )
        .unwrap();
        let err = ConnectionStore::load(path).err().unwrap();
        assert_eq!(err.kind, crate::error::ErrorKind::Config);
    }

    /// 読み込めなかったストアは保存を拒否し、元のファイルを書き換えないことを確かめる。
    #[test]
    fn read_only_store_refuses_writes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("c.json");
        fs::write(&path, r#"{"version": 99, "connections": []}"#).unwrap();
        let err = ConnectionStore::load(path.clone()).err().unwrap();
        let store = ConnectionStore::read_only(path.clone(), err.message);
        assert!(store.upsert(sqlite_profile("x")).is_err());
        assert!(store.arrange(&[]).is_err());
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            r#"{"version": 99, "connections": []}"#
        );
    }

    /// 並びとグループがファイルに反映され、読み直しても同じになることを確かめる。
    #[test]
    fn arrange_persists_order_and_groups() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("c.json");
        let store = ConnectionStore::load(path.clone()).unwrap();
        let ids: Vec<String> = ["a", "b", "c"]
            .into_iter()
            .map(|name| store.upsert(sqlite_profile(name)).unwrap().id)
            .collect();

        store
            .arrange(&[
                place(&ids[2], Some("本番")),
                place(&ids[0], None),
                place(&ids[1], Some("本番")),
            ])
            .unwrap();

        let loaded: Vec<_> = ConnectionStore::load(path)
            .unwrap()
            .list()
            .into_iter()
            .map(|p| (p.name, p.group))
            .collect();
        assert_eq!(
            loaded,
            vec![
                ("c".to_owned(), Some("本番".to_owned())),
                ("a".to_owned(), None),
                ("b".to_owned(), Some("本番".to_owned())),
            ]
        );
    }

    /// ID の不足・重複・未知の ID や、正しくないグループ名では何も変えず、ファイルも書き換えないことを確かめる。
    #[test]
    fn arrange_rejects_mismatched_ids_and_bad_groups() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("c.json");
        let store = ConnectionStore::load(path.clone()).unwrap();
        let a = store.upsert(sqlite_profile("a")).unwrap().id;
        let b = store.upsert(sqlite_profile("b")).unwrap().id;
        let before = fs::read_to_string(&path).unwrap();

        for placements in [
            vec![place(&b, None)],
            vec![place(&b, None), place(&b, None)],
            vec![place(&b, None), place("unknown", None)],
            vec![place(&b, None), place(&a, None), place("unknown", None)],
            vec![place(&b, Some(" 本番")), place(&a, None)],
            vec![place(&b, Some("")), place(&a, None)],
        ] {
            assert!(store.arrange(&placements).is_err(), "{placements:?}");
        }

        let names: Vec<_> = store.list().into_iter().map(|p| p.name).collect();
        assert_eq!(names, vec!["a", "b"]);
        assert_eq!(fs::read_to_string(&path).unwrap(), before);
    }

    /// 不正な接続定義は保存しないことを確かめる。
    #[test]
    fn upsert_rejects_invalid_profile() {
        let dir = tempfile::tempdir().unwrap();
        let store = ConnectionStore::load(dir.path().join("c.json")).unwrap();
        let mut invalid = sqlite_profile("x");
        invalid.sqlite_path = None;
        assert!(store.upsert(invalid).is_err());
        assert!(store.list().is_empty());
    }
}
