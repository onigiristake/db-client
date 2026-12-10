use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use super::model::{validate_access_profile_id, validate_display_name};
use super::write_atomic;
use crate::db::mysqldump::check_tool_path;
use crate::error::{AppError, AppResult};

pub const DEFAULT_ROW_LIMIT: u32 = 1_000;
pub const MAX_ROW_LIMIT: u32 = 100_000;
const MAX_SHORTCUT_NAME_LEN: usize = 32;
const MAX_SHORTCUT_KEYS_LEN: usize = 64;
pub const MAX_PROFILE_NAME_CHARS: usize = 50;
const READ_ONLY_PROFILE_ID: &str = "read-only";
const READ_ONLY_PROFILE_NAME: &str = "読み取り専用";
pub const DEFAULT_SKIN: &str = "simple";
pub const BUILTIN_SKINS: [&str; 1] = [DEFAULT_SKIN];
const MAX_SKIN_ID_LEN: usize = 64;

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum KeywordCase {
    #[default]
    Upper,
    Lower,
    Preserve,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SqlIndent {
    #[default]
    Spaces2,
    Spaces4,
    Tab,
    None,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SqlFormat {
    #[serde(default)]
    pub keyword_case: KeywordCase,
    #[serde(default)]
    pub indent: SqlIndent,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Restrictions {
    #[serde(default)]
    pub sql_write: bool,
    #[serde(default)]
    pub schema_change: bool,
    #[serde(default)]
    pub data_edit: bool,
}

impl Restrictions {
    /// すべてを禁止する制限を返す。
    ///
    /// 戻り値: SQL での書き込み・スキーマの変更・テーブルデータの編集をすべて禁止する制限。
    pub fn all() -> Self {
        Self {
            sql_write: true,
            schema_change: true,
            data_edit: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AccessProfile {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub restrictions: Restrictions,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    #[serde(default = "default_row_limit")]
    pub row_limit: u32,
    #[serde(default = "default_true")]
    pub history_enabled: bool,
    #[serde(default)]
    pub reduce_transparency: bool,
    #[serde(default = "default_skin")]
    pub skin: String,
    #[serde(default)]
    pub mysqldump_path: Option<String>,
    #[serde(default)]
    pub shortcuts: BTreeMap<String, Option<String>>,
    #[serde(default = "default_profiles")]
    pub profiles: Vec<AccessProfile>,
    #[serde(default)]
    pub sql_format: SqlFormat,
}

impl Default for Settings {
    /// 初期設定を返す。
    ///
    /// 戻り値: 取得上限 1,000 行・履歴を記録する・透明効果を減らさない・Simple（最小限）の見た目・
    /// mysqldump の場所は未設定・ショートカットは既定（画面側で補う）・プロファイルは「読み取り専用」だけ・
    /// SQL の整形は予約語を大文字にして 2 スペースで字下げする設定。
    fn default() -> Self {
        Self {
            row_limit: DEFAULT_ROW_LIMIT,
            history_enabled: true,
            reduce_transparency: false,
            skin: default_skin(),
            mysqldump_path: None,
            shortcuts: BTreeMap::new(),
            profiles: default_profiles(),
            sql_format: SqlFormat::default(),
        }
    }
}

/// 最初から用意するプロファイルを返す。設定ファイルにプロファイルの項目がないときだけ使う。
///
/// 戻り値: すべてを禁止する「読み取り専用」だけの一覧。
fn default_profiles() -> Vec<AccessProfile> {
    vec![AccessProfile {
        id: READ_ONLY_PROFILE_ID.to_owned(),
        name: READ_ONLY_PROFILE_NAME.to_owned(),
        restrictions: Restrictions::all(),
    }]
}

/// 既定の取得上限を返す。
///
/// 戻り値: 既定の行数。
fn default_row_limit() -> u32 {
    DEFAULT_ROW_LIMIT
}

/// serde の既定値用に `true` を返す。
///
/// 戻り値: `true`。
fn default_true() -> bool {
    true
}

/// 既定の見た目（テーマ）の ID を返す。
///
/// 戻り値: Simple の ID。
fn default_skin() -> String {
    DEFAULT_SKIN.to_owned()
}

/// 組み込みのテーマの ID かどうかを返す。
///
/// 引数: `id` は見た目（テーマ）の ID。
/// 戻り値: 組み込みのテーマの ID なら `true`。
fn is_builtin_skin(id: &str) -> bool {
    BUILTIN_SKINS.contains(&id)
}

/// 設定に保存する見た目が、組み込みのテーマかを確かめる。
/// 今の設定と同じ ID は確かめない（以前の版で保存した、今はない見た目のままでも、ほかの設定を保存できるようにするため）。
///
/// 引数: `next` は保存する見た目の ID、`current` は今の設定の見た目の ID。
/// 戻り値: 選べる ID なら `()`。組み込みになければ `Invalid`。
pub fn ensure_skin_selectable(next: &str, current: &str) -> AppResult<()> {
    if next == current || is_builtin_skin(next) {
        return Ok(());
    }
    Err(AppError::invalid(
        "選んだテーマが見つかりません。別のテーマを選んでください",
    ))
}

/// 見た目（テーマ）の ID の形を確かめる。組み込みかどうかは確かめない
/// （以前の版で保存した、今はない見た目の ID でも設定ファイルを読めるようにするため）。
///
/// 引数: `id` は見た目（テーマ）の ID。
/// 戻り値: 空でなく、上限以下の長さで、英小文字・数字・`:`・`-` だけでできていれば `true`。
fn is_well_formed_skin_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_SKIN_ID_LEN
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == ':' || c == '-')
}

impl Settings {
    /// 値の範囲と、見た目（テーマ）の ID の形（英小文字・数字・`:`・`-`）と、mysqldump の場所（ファイル名が mysqldump・mariadb-dump か）と、
    /// ショートカットの形（操作名は英字、キーは英数字と `+`）と、プロファイル（ID の形・名前、どちらも重ならない）を確かめる。
    /// キーの重なりや、見た目の ID が組み込みかどうかなどは、ほかで確かめる。
    ///
    /// 戻り値: 問題がなければ `()`。
    fn validate(&self) -> AppResult<()> {
        if self.row_limit == 0 || self.row_limit > MAX_ROW_LIMIT {
            return Err(AppError::invalid(format!(
                "取得上限は 1〜{MAX_ROW_LIMIT} 行の範囲で指定してください"
            )));
        }
        if !is_well_formed_skin_id(&self.skin) {
            return Err(AppError::invalid(
                "見た目（テーマ）の ID の形が正しくありません",
            ));
        }
        if let Some(path) = &self.mysqldump_path {
            check_tool_path(path)?;
        }
        for (name, keys) in &self.shortcuts {
            let name_ok = !name.is_empty()
                && name.len() <= MAX_SHORTCUT_NAME_LEN
                && name.chars().all(|c| c.is_ascii_alphabetic());
            let keys_ok = keys.as_deref().is_none_or(|keys| {
                !keys.is_empty()
                    && keys.len() <= MAX_SHORTCUT_KEYS_LEN
                    && keys.chars().all(|c| c.is_ascii_alphanumeric() || c == '+')
            });
            if !name_ok || !keys_ok {
                return Err(AppError::invalid("キーマップの設定の形が正しくありません"));
            }
        }
        let mut ids = HashSet::new();
        let mut names = HashSet::new();
        for profile in &self.profiles {
            validate_access_profile_id(&profile.id)?;
            validate_display_name(&profile.name, "プロファイル名", MAX_PROFILE_NAME_CHARS)?;
            if !ids.insert(profile.id.as_str()) {
                return Err(AppError::invalid("プロファイルの ID が重なっています"));
            }
            if !names.insert(profile.name.as_str()) {
                return Err(AppError::invalid(format!(
                    "同じ名前のプロファイルがあります（{}）",
                    profile.name
                )));
            }
        }
        Ok(())
    }

    /// ID でプロファイルを探す。
    ///
    /// 引数: `id` はプロファイルの ID。
    /// 戻り値: 見つかればプロファイル。
    pub fn profile(&self, id: &str) -> Option<&AccessProfile> {
        self.profiles.iter().find(|profile| profile.id == id)
    }
}

pub struct SettingsStore {
    path: PathBuf,
    settings: Mutex<Settings>,
    read_only_reason: Option<String>,
}

impl SettingsStore {
    /// 設定ファイルを読み込む。ファイルがなければ初期設定で始める。
    ///
    /// 引数: `path` は設定ファイルの場所。
    /// 戻り値: 読み込んだストア。
    pub fn load(path: PathBuf) -> AppResult<Self> {
        let settings = if path.exists() {
            serde_json::from_str(&fs::read_to_string(&path)?)?
        } else {
            Settings::default()
        };
        Ok(Self {
            path,
            settings: Mutex::new(settings),
            read_only_reason: None,
        })
    }

    /// ファイルを読み込めなかったときに、初期設定で保存できない状態のストアを作る。
    ///
    /// 引数: `path` は設定ファイルの場所、`reason` は読み込めなかった理由。
    /// 戻り値: 保存できないストア。
    pub fn read_only(path: PathBuf, reason: String) -> Self {
        Self {
            path,
            settings: Mutex::new(Settings::default()),
            read_only_reason: Some(reason),
        }
    }

    /// 現在の設定を返す。
    ///
    /// 戻り値: 設定の複製。
    pub fn get(&self) -> Settings {
        self.settings
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// 設定を確かめてから保存する。
    ///
    /// 引数: `settings` は新しい設定。
    /// 戻り値: 保存した設定。
    pub fn save(&self, settings: Settings) -> AppResult<Settings> {
        settings.validate()?;
        if let Some(reason) = &self.read_only_reason {
            return Err(AppError::config(format!(
                "設定ファイルを読み込めなかったため保存できません（{reason}）"
            )));
        }
        write_atomic(&self.path, &serde_json::to_vec_pretty(&settings)?)?;
        *self
            .settings
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = settings.clone();
        Ok(settings)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::ErrorKind;

    /// 保存した設定を読み直せることと、範囲外の値を拒否することを確かめる。
    #[test]
    fn save_and_reload() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let store = SettingsStore::load(path.clone()).unwrap();
        assert_eq!(store.get(), Settings::default());

        let next = Settings {
            row_limit: 500,
            history_enabled: false,
            reduce_transparency: true,
            skin: "unknown-theme".to_owned(),
            mysqldump_path: Some(
                std::env::temp_dir()
                    .join("mysqldump")
                    .to_string_lossy()
                    .into_owned(),
            ),
            shortcuts: BTreeMap::from([
                ("newQuery".to_owned(), Some("Mod+Shift+KeyN".to_owned())),
                ("closeWindow".to_owned(), None),
            ]),
            profiles: vec![AccessProfile {
                id: "write-guard".to_owned(),
                name: "書き込み禁止".to_owned(),
                restrictions: Restrictions {
                    sql_write: true,
                    ..Restrictions::default()
                },
            }],
            sql_format: SqlFormat {
                keyword_case: KeywordCase::Lower,
                indent: SqlIndent::Tab,
            },
        };
        store.save(next.clone()).unwrap();
        assert_eq!(SettingsStore::load(path).unwrap().get(), next);

        let invalid = Settings {
            row_limit: 0,
            history_enabled: true,
            reduce_transparency: false,
            skin: DEFAULT_SKIN.to_owned(),
            mysqldump_path: None,
            shortcuts: BTreeMap::new(),
            profiles: Vec::new(),
            sql_format: SqlFormat::default(),
        };
        assert!(store.save(invalid).is_err());
        let not_dump = Settings {
            mysqldump_path: Some("/bin/sh".to_owned()),
            ..Settings::default()
        };
        assert!(store.save(not_dump).is_err());
        for (name, keys) in [
            ("new-query", "Mod+KeyN"),
            ("newQuery", "Mod KeyN"),
            ("newQuery", ""),
        ] {
            let bad_shortcut = Settings {
                shortcuts: BTreeMap::from([(name.to_owned(), Some(keys.to_owned()))]),
                ..Settings::default()
            };
            assert!(store.save(bad_shortcut).is_err(), "{name}={keys}");
        }
        assert_eq!(store.get(), next);
    }

    /// 項目が足りない古い設定ファイルも、足りない項目を既定値で補って読めることを確かめる。
    #[test]
    fn missing_fields_use_defaults() {
        let settings: Settings = serde_json::from_str(r#"{"rowLimit": 200}"#).unwrap();
        assert_eq!(settings.row_limit, 200);
        assert!(settings.history_enabled);
        assert!(!settings.reduce_transparency);
        assert_eq!(settings.skin, DEFAULT_SKIN);
        assert_eq!(settings.mysqldump_path, None);
        assert!(settings.shortcuts.is_empty());
        assert_eq!(settings.profiles, default_profiles());
        assert_eq!(settings.sql_format, SqlFormat::default());
        let json = serde_json::to_value(SqlFormat::default()).unwrap();
        assert_eq!(
            json,
            serde_json::json!({"keywordCase": "upper", "indent": "spaces2"})
        );
        let emptied: Settings = serde_json::from_str(r#"{"profiles": []}"#).unwrap();
        assert!(emptied.profiles.is_empty());
    }

    /// 字下げの設定を、画面と同じ名前（`spaces2`・`spaces4`・`tab`・`none`）で読み書きすることを確かめる。
    #[test]
    fn sql_indent_uses_screen_names() {
        for (indent, name) in [
            (SqlIndent::Spaces2, "spaces2"),
            (SqlIndent::Spaces4, "spaces4"),
            (SqlIndent::Tab, "tab"),
            (SqlIndent::None, "none"),
        ] {
            assert_eq!(serde_json::to_value(indent).unwrap(), name);
            assert_eq!(
                serde_json::from_value::<SqlIndent>(serde_json::json!(name)).unwrap(),
                indent
            );
        }
    }

    /// プロファイルの ID・名前の形と重なりを確かめることを確かめる。
    #[test]
    fn validates_profiles() {
        let profile = |id: &str, name: &str| AccessProfile {
            id: id.to_owned(),
            name: name.to_owned(),
            restrictions: Restrictions::default(),
        };
        let with = |profiles: Vec<AccessProfile>| Settings {
            profiles,
            ..Settings::default()
        };
        assert!(
            with(vec![profile("a", "本番"), profile("b", "検証")])
                .validate()
                .is_ok()
        );
        for bad in [
            vec![profile("a", "本番"), profile("a", "検証")],
            vec![profile("a", "本番"), profile("b", "本番")],
            vec![profile("", "本番")],
            vec![profile("a", " 本番")],
            vec![profile("a", "")],
            vec![profile("a", &"あ".repeat(MAX_PROFILE_NAME_CHARS + 1))],
        ] {
            assert!(with(bad.clone()).validate().is_err(), "{bad:?}");
        }
    }

    /// 組み込みの見た目の ID が同じ文字列の ID として読め、既定は simple で書き出すことを確かめる。
    #[test]
    fn saved_skins_load_as_same_ids() {
        for id in BUILTIN_SKINS {
            let settings: Settings =
                serde_json::from_value(serde_json::json!({ "skin": id })).unwrap();
            assert_eq!(settings.skin, id);
            assert!(is_builtin_skin(&settings.skin));
        }
        let json = serde_json::to_value(Settings::default()).unwrap();
        assert_eq!(json["skin"], "simple");
    }

    /// 組み込みの見た目と今の設定と同じ ID は選べ、組み込みにない新しい ID は選べないことを確かめる。
    #[test]
    fn checks_selectable_skins() {
        let unknown = "user:0f8fad5b-d9cb-469f-a165-70867728950e";
        for builtin in BUILTIN_SKINS {
            assert!(ensure_skin_selectable(builtin, unknown).is_ok());
        }
        assert!(ensure_skin_selectable(unknown, unknown).is_ok());
        for bad in [unknown, "bento", "user:../x", ""] {
            assert_eq!(
                ensure_skin_selectable(bad, DEFAULT_SKIN).unwrap_err().kind,
                ErrorKind::Invalid,
                "{bad}"
            );
        }
    }

    /// 見た目の ID は形だけを確かめ、英小文字・数字・`:`・`-` で上限以下の長さの ID だけを通すことを確かめる。
    #[test]
    fn validates_skin_id_format() {
        let with = |skin: &str| Settings {
            skin: skin.to_owned(),
            ..Settings::default()
        };
        let longest = "a".repeat(MAX_SKIN_ID_LEN);
        for ok in [
            "simple",
            "user:0f8fad5b-d9cb-469f-a165-70867728950e",
            "unknown-theme",
            longest.as_str(),
        ] {
            assert!(with(ok).validate().is_ok(), "{ok}");
        }
        let too_long = "a".repeat(MAX_SKIN_ID_LEN + 1);
        for bad in [
            "",
            too_long.as_str(),
            "Simple",
            "user:../x",
            "user/x",
            "user:x y",
            "user_x",
            "テーマ",
            "user:0F8FAD5B-D9CB-469F-A165-70867728950E",
        ] {
            assert!(with(bad).validate().is_err(), "{bad}");
        }
    }
}
