use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};

pub const DEFAULT_THEME_ID: &str = "blue";
const HEX_COLOR_DIGITS: usize = 6;
pub const MAX_GROUP_NAME_CHARS: usize = 50;
pub const MAX_ACCESS_PROFILE_ID_LEN: usize = 64;
pub const DEFAULT_MYSQL_PORT: u16 = 3306;
pub const DEFAULT_SSH_PORT: u16 = 22;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Driver {
    Mysql,
    Mariadb,
    Sqlite,
}

impl Driver {
    /// MySQL プロトコルで接続する種類かどうかを返す。
    ///
    /// 戻り値: MySQL か MariaDB なら `true`。
    pub fn is_mysql_family(self) -> bool {
        matches!(self, Driver::Mysql | Driver::Mariadb)
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum SslMode {
    #[default]
    Disabled,
    Verify,
    NoVerify,
}

/// テーマの明暗。`System` は OS の設定に合わせる。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ThemeAppearance {
    System,
    Light,
    Dark,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(
    tag = "method",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SshAuth {
    Agent,
    Key {
        key_path: String,
        save_passphrase: bool,
    },
    Password {
        save_password: bool,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SshHop {
    Config {
        id: String,
        alias: String,
    },
    Manual {
        id: String,
        host: String,
        port: u16,
        user: String,
        auth: SshAuth,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionProfile {
    pub id: String,
    pub name: String,
    pub driver: Driver,
    #[serde(default)]
    pub host: String,
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub database: Option<String>,
    #[serde(default)]
    pub save_password: bool,
    #[serde(default)]
    pub ssl_mode: SslMode,
    #[serde(default)]
    pub sqlite_path: Option<String>,
    #[serde(default)]
    pub ssh_hops: Vec<SshHop>,
    #[serde(default = "default_theme")]
    pub theme_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub theme_color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub appearance: Option<ThemeAppearance>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access_profile_id: Option<String>,
}

/// 既定のポート番号を返す。
///
/// 戻り値: MySQL の既定ポート。
fn default_port() -> u16 {
    DEFAULT_MYSQL_PORT
}

/// 既定のテーマ ID を返す。
///
/// 戻り値: 既定の色（ブルー）の ID。
fn default_theme() -> String {
    DEFAULT_THEME_ID.to_owned()
}

impl ConnectionProfile {
    /// 保存前に必須項目と値の範囲を確かめる。
    ///
    /// 戻り値: 問題がなければ `()`、あれば `Invalid` のエラー。
    pub fn validate(&self) -> AppResult<()> {
        if self.name.trim().is_empty() {
            return Err(AppError::invalid("接続名を入力してください"));
        }
        match self.driver {
            Driver::Sqlite => {
                let path = self.sqlite_path.as_deref().unwrap_or("").trim();
                if path.is_empty() {
                    return Err(AppError::invalid("SQLite のファイルを選んでください"));
                }
                if !self.ssh_hops.is_empty() {
                    return Err(AppError::invalid("SQLite では SSH を使えません"));
                }
            }
            Driver::Mysql | Driver::Mariadb => {
                if self.host.trim().is_empty() {
                    return Err(AppError::invalid("ホストを入力してください"));
                }
                if self.port == 0 {
                    return Err(AppError::invalid("ポート番号を入力してください"));
                }
                if self.username.trim().is_empty() {
                    return Err(AppError::invalid("ユーザー名を入力してください"));
                }
            }
        }
        if let Some(color) = &self.theme_color
            && !is_hex_color(color)
        {
            return Err(AppError::invalid(
                "テーマの色は #RRGGBB の形で指定してください",
            ));
        }
        for (index, hop) in self.ssh_hops.iter().enumerate() {
            hop.validate(index + 1)?;
        }
        validate_group(self.group.as_deref())?;
        if let Some(id) = &self.access_profile_id {
            validate_access_profile_id(id)?;
        }
        Ok(())
    }
}

/// 接続のグループ名を確かめる。グループなし（`None`）はそのまま通す。
///
/// 引数: `group` はグループ名。
/// 戻り値: 空・前後に空白がある・50 文字を超える・制御文字を含む場合は `Invalid`。
pub fn validate_group(group: Option<&str>) -> AppResult<()> {
    match group {
        Some(name) => validate_display_name(name, "グループ名", MAX_GROUP_NAME_CHARS),
        None => Ok(()),
    }
}

/// 画面に出す名前（グループ名・プロファイル名など）を確かめる。
///
/// 引数: `name` は名前、`label` はエラーに出す項目名、`max_chars` は最大の文字数。
/// 戻り値: 空・前後に空白がある・最大の文字数を超える・制御文字を含む場合は `Invalid`。
pub fn validate_display_name(name: &str, label: &str, max_chars: usize) -> AppResult<()> {
    if name.is_empty() || name.trim() != name {
        return Err(AppError::invalid(format!(
            "{label}は空にせず、前後に空白を付けずに入力してください"
        )));
    }
    if name.chars().count() > max_chars {
        return Err(AppError::invalid(format!(
            "{label}は {max_chars} 文字以内にしてください"
        )));
    }
    if name.chars().any(char::is_control) {
        return Err(AppError::invalid(format!("{label}に制御文字は使えません")));
    }
    Ok(())
}

/// プロファイルの ID の形を確かめる。
///
/// 引数: `id` はプロファイルの ID。
/// 戻り値: 空・長すぎる・空白や制御文字を含む場合は `Invalid`。
pub fn validate_access_profile_id(id: &str) -> AppResult<()> {
    let well_formed = !id.is_empty()
        && id.len() <= MAX_ACCESS_PROFILE_ID_LEN
        && !id.chars().any(|c| c.is_whitespace() || c.is_control());
    if well_formed {
        Ok(())
    } else {
        Err(AppError::invalid("プロファイルの ID が正しくありません"))
    }
}

/// `#RRGGBB` の形の色かどうかを返す。
///
/// 引数: `value` は色の文字列。
/// 戻り値: `#` と 16 進 6 桁なら `true`。
fn is_hex_color(value: &str) -> bool {
    value.strip_prefix('#').is_some_and(|digits| {
        digits.len() == HEX_COLOR_DIGITS && digits.chars().all(|c| c.is_ascii_hexdigit())
    })
}

impl SshHop {
    /// ホップの ID を返す。
    ///
    /// 戻り値: ホップを識別する文字列。
    pub fn id(&self) -> &str {
        match self {
            SshHop::Config { id, .. } | SshHop::Manual { id, .. } => id,
        }
    }

    /// ホップの入力内容を確かめる。
    ///
    /// 引数: `position` は 1 始まりの段数（エラーメッセージ用）。
    /// 戻り値: 問題がなければ `()`。
    fn validate(&self, position: usize) -> AppResult<()> {
        match self {
            SshHop::Config { alias, .. } => {
                if alias.trim().is_empty() {
                    return Err(AppError::invalid(format!(
                        "SSH {position} 段目の Host を入力してください"
                    )));
                }
            }
            SshHop::Manual {
                host,
                port,
                user,
                auth,
                ..
            } => {
                if host.trim().is_empty() {
                    return Err(AppError::invalid(format!(
                        "SSH {position} 段目のホストを入力してください"
                    )));
                }
                if *port == 0 {
                    return Err(AppError::invalid(format!(
                        "SSH {position} 段目のポート番号を入力してください"
                    )));
                }
                if user.trim().is_empty() {
                    return Err(AppError::invalid(format!(
                        "SSH {position} 段目のユーザー名を入力してください"
                    )));
                }
                if let SshAuth::Key { key_path, .. } = auth
                    && key_path.trim().is_empty()
                {
                    return Err(AppError::invalid(format!(
                        "SSH {position} 段目の鍵ファイルを選んでください"
                    )));
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// テスト用の MySQL 接続定義を作る。
    ///
    /// 戻り値: 必須項目を埋めた接続定義。
    fn mysql_profile() -> ConnectionProfile {
        ConnectionProfile {
            id: "c1".into(),
            name: "local".into(),
            driver: Driver::Mysql,
            host: "127.0.0.1".into(),
            port: 3306,
            username: "root".into(),
            database: None,
            save_password: true,
            ssl_mode: SslMode::Disabled,
            sqlite_path: None,
            ssh_hops: vec![],
            theme_id: "blue".into(),
            theme_color: None,
            appearance: None,
            group: None,
            access_profile_id: None,
        }
    }

    /// グループ名は、なし・普通の名前を通し、空・前後の空白・長すぎ・制御文字を拒否することを確かめる。
    #[test]
    fn validates_group_names() {
        let mut profile = mysql_profile();
        assert!(profile.validate().is_ok());
        profile.group = Some("本番".into());
        assert!(profile.validate().is_ok());
        for bad in [
            String::new(),
            " 本番".to_owned(),
            "本番 ".to_owned(),
            "あ".repeat(MAX_GROUP_NAME_CHARS + 1),
            "本\n番".to_owned(),
        ] {
            profile.group = Some(bad.clone());
            assert!(profile.validate().is_err(), "{bad:?}");
        }
        profile.group = Some("あ".repeat(MAX_GROUP_NAME_CHARS));
        assert!(profile.validate().is_ok());
    }

    /// プロファイルの ID は、なし・普通の ID を通し、空・空白入り・長すぎを拒否することを確かめる。
    #[test]
    fn validates_access_profile_ids() {
        let mut profile = mysql_profile();
        profile.access_profile_id = Some("read-only".into());
        assert!(profile.validate().is_ok());
        for bad in [
            String::new(),
            "read only".to_owned(),
            "a".repeat(MAX_ACCESS_PROFILE_ID_LEN + 1),
        ] {
            profile.access_profile_id = Some(bad.clone());
            assert!(profile.validate().is_err(), "{bad:?}");
        }
    }

    /// フロントが送る camelCase の JSON を読めることを確かめる。
    #[test]
    fn deserializes_camel_case_json() {
        let json = r#"{
            "id": "x", "name": "n", "driver": "mariadb", "host": "h", "port": 3307,
            "username": "u", "savePassword": false, "sslMode": "noVerify",
            "sshHops": [
                {"kind": "config", "id": "h1", "alias": "bastion"},
                {"kind": "manual", "id": "h2", "host": "10.0.0.1", "port": 22, "user": "ec2-user",
                 "auth": {"method": "key", "keyPath": "~/.ssh/id_ed25519", "savePassphrase": true}}
            ],
            "themeId": "red"
        }"#;
        let profile: ConnectionProfile = serde_json::from_str(json).unwrap();
        assert_eq!(profile.driver, Driver::Mariadb);
        assert_eq!(profile.ssl_mode, SslMode::NoVerify);
        assert_eq!(profile.ssh_hops.len(), 2);
        match &profile.ssh_hops[1] {
            SshHop::Manual { auth, .. } => assert_eq!(
                auth,
                &SshAuth::Key {
                    key_path: "~/.ssh/id_ed25519".into(),
                    save_passphrase: true
                }
            ),
            other => panic!("unexpected hop: {other:?}"),
        }
    }

    /// 必須項目が欠けた接続定義を拒否することを確かめる。
    #[test]
    fn validate_rejects_missing_fields() {
        assert!(mysql_profile().validate().is_ok());

        let mut no_host = mysql_profile();
        no_host.host = " ".into();
        assert!(no_host.validate().is_err());

        let mut sqlite = mysql_profile();
        sqlite.driver = Driver::Sqlite;
        assert!(sqlite.validate().is_err());
        sqlite.sqlite_path = Some("/tmp/a.db".into());
        assert!(sqlite.validate().is_ok());
        sqlite.ssh_hops.push(SshHop::Config {
            id: "h".into(),
            alias: "b".into(),
        });
        assert!(sqlite.validate().is_err());
    }

    /// テーマの色と明暗は省略でき、省略したときは書き出さないことを確かめる。
    #[test]
    fn theme_fields_are_optional() {
        let json = r#"{"id": "x", "name": "n", "driver": "mysql", "themeId": "production"}"#;
        let profile: ConnectionProfile = serde_json::from_str(json).unwrap();
        assert_eq!(profile.theme_id, "production");
        assert_eq!(profile.theme_color, None);
        assert_eq!(profile.appearance, None);
        let written = serde_json::to_value(&profile).unwrap();
        assert!(written.get("themeColor").is_none());
        assert!(written.get("appearance").is_none());

        let mut custom = mysql_profile();
        custom.theme_id = "custom".into();
        custom.theme_color = Some("#7C4DFF".into());
        custom.appearance = Some(ThemeAppearance::Dark);
        let text = serde_json::to_string(&custom).unwrap();
        assert!(text.contains(r#""appearance":"dark""#));
        let back: ConnectionProfile = serde_json::from_str(&text).unwrap();
        assert_eq!(back, custom);

        let unknown = r#"{"id": "x", "name": "n", "driver": "mysql", "appearance": "auto"}"#;
        assert!(serde_json::from_str::<ConnectionProfile>(unknown).is_err());
    }

    /// テーマの色が `#RRGGBB` の形でなければ拒否することを確かめる。
    #[test]
    fn validate_rejects_malformed_theme_color() {
        let mut profile = mysql_profile();
        for valid in ["#000000", "#7c4dff", "#FFFFFF"] {
            profile.theme_color = Some(valid.into());
            assert!(profile.validate().is_ok(), "{valid}");
        }
        for invalid in [
            "",
            "#",
            "7C4DFF",
            "#7C4DF",
            "#7C4DFF0",
            "#GGGGGG",
            "red",
            "#ｆｆｆｆｆｆ",
        ] {
            profile.theme_color = Some(invalid.into());
            assert!(profile.validate().is_err(), "{invalid}");
        }
    }
}
