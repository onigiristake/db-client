use keyring::Entry;

use crate::error::{AppError, AppResult};

pub const SERVICE: &str = "io.github.onigiristake.dbclient";
const MAX_SECRET_UTF16_UNITS: usize = 1_280;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SecretKey {
    DbPassword {
        connection_id: String,
    },
    SshPassword {
        user: String,
        host: String,
        port: u16,
    },
    KeyPassphrase {
        key_path: String,
    },
}

impl SecretKey {
    /// キーチェーンに保存するときのアカウント名を返す。
    ///
    /// 戻り値: 秘密情報の種類と対象を表す文字列。
    pub fn account(&self) -> String {
        match self {
            SecretKey::DbPassword { connection_id } => format!("db:{connection_id}"),
            SecretKey::SshPassword { user, host, port } => {
                format!("ssh-password:{user}@{host}:{port}")
            }
            SecretKey::KeyPassphrase { key_path } => format!("ssh-passphrase:{key_path}"),
        }
    }
}

/// 保存できる長さかどうかを確かめる。Windows の資格情報マネージャーの上限に合わせる。
///
/// 引数: `value` は保存する値。
/// 戻り値: 上限以内なら `()`。
pub fn check_storable(value: &str) -> AppResult<()> {
    if value.encode_utf16().count() > MAX_SECRET_UTF16_UNITS {
        return Err(AppError::secret(format!(
            "パスワードが長すぎるため保存できません（{MAX_SECRET_UTF16_UNITS} 文字まで）"
        )));
    }
    Ok(())
}

/// キーチェーンの項目を開く。
///
/// 引数: `key` は対象の秘密情報。
/// 戻り値: キーチェーンの項目。
fn entry(key: &SecretKey) -> AppResult<Entry> {
    Ok(Entry::new(SERVICE, &key.account())?)
}

/// 保存済みの秘密情報を読む。
///
/// 引数: `key` は対象の秘密情報。
/// 戻り値: 保存されていれば値、なければ `None`。
pub fn get(key: &SecretKey) -> AppResult<Option<String>> {
    match entry(key)?.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(err) => Err(err.into()),
    }
}

/// 秘密情報を保存する。
///
/// 引数: `key` は対象、`value` は保存する値。
/// 戻り値: 成功時は `()`。
pub fn set(key: &SecretKey, value: &str) -> AppResult<()> {
    check_storable(value)?;
    entry(key)?.set_password(value)?;
    Ok(())
}

/// 秘密情報を削除する。保存されていなくてもエラーにしない。
///
/// 引数: `key` は対象の秘密情報。
/// 戻り値: 成功時は `()`。
pub fn delete(key: &SecretKey) -> AppResult<()> {
    match entry(key)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(err) => Err(err.into()),
    }
}

/// キーチェーンの読み取りを別スレッドで行う。OS の確認ダイアログで待たされても非同期処理を止めない。
///
/// 引数: `key` は対象の秘密情報。
/// 戻り値: 保存されていれば値。
pub async fn get_async(key: SecretKey) -> AppResult<Option<String>> {
    tokio::task::spawn_blocking(move || get(&key)).await?
}

/// キーチェーンへの保存を別スレッドで行う。
///
/// 引数: `key` は対象、`value` は保存する値。
/// 戻り値: 成功時は `()`。
pub async fn set_async(key: SecretKey, value: String) -> AppResult<()> {
    tokio::task::spawn_blocking(move || set(&key, &value)).await?
}

/// キーチェーンからの削除を別スレッドで行う。
///
/// 引数: `key` は対象の秘密情報。
/// 戻り値: 成功時は `()`。
pub async fn delete_async(key: SecretKey) -> AppResult<()> {
    tokio::task::spawn_blocking(move || delete(&key)).await?
}

#[cfg(test)]
mod tests {
    use super::*;

    /// アカウント名が種類ごとに区別できる形になることを確かめる。
    #[test]
    fn account_names_are_distinct() {
        assert_eq!(
            SecretKey::DbPassword {
                connection_id: "abc".into()
            }
            .account(),
            "db:abc"
        );
        assert_eq!(
            SecretKey::SshPassword {
                user: "ec2-user".into(),
                host: "10.0.0.1".into(),
                port: 2222
            }
            .account(),
            "ssh-password:ec2-user@10.0.0.1:2222"
        );
        assert_eq!(
            SecretKey::KeyPassphrase {
                key_path: "/home/a/.ssh/id_rsa".into()
            }
            .account(),
            "ssh-passphrase:/home/a/.ssh/id_rsa"
        );
    }

    /// 上限を超える値を拒否することを確かめる。
    #[test]
    fn rejects_too_long_value() {
        assert!(check_storable(&"a".repeat(MAX_SECRET_UTF16_UNITS)).is_ok());
        assert!(check_storable(&"a".repeat(MAX_SECRET_UTF16_UNITS + 1)).is_err());
    }

    /// キーチェーンのサービス名が、tauri.conf.json のアプリ識別子と同じであることを確かめる。
    /// 片方だけ変えると、保存先のフォルダとパスワードの保存先が食い違うため。
    #[test]
    fn service_matches_app_identifier() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(config["identifier"].as_str(), Some(SERVICE));
    }
}
