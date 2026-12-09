use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use hmac::{Hmac, Mac};
use russh::keys::PublicKey;
use sha1::Sha1;

use super::pattern::{match_pattern_list, split_negation};
use crate::config::model::DEFAULT_SSH_PORT;
use crate::error::{AppError, AppResult};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostKeyStatus {
    Trusted,
    Unknown { other_types_known: bool },
    Changed { file: PathBuf, line: usize },
    Revoked,
    Unreadable { file: PathBuf, reason: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Marker {
    None,
    Revoked,
    CertAuthority,
}

pub struct KnownHostsVerifier {
    read_files: Vec<PathBuf>,
    optional_files: Vec<PathBuf>,
    app_file: PathBuf,
}

impl KnownHostsVerifier {
    /// 照合に使うファイルを指定して作る。
    ///
    /// 引数: `user_files` は利用者の known_hosts（`UserKnownHostsFile`）、`app_file` はアプリ専用の known_hosts。
    /// 戻り値: 照合役。
    pub fn new(user_files: Vec<PathBuf>, app_file: PathBuf) -> Self {
        let mut read_files = user_files;
        read_files.push(app_file.clone());
        Self {
            read_files,
            optional_files: global_known_hosts(),
            app_file,
        }
    }

    /// サーバのホスト鍵が登録済みかを調べる。利用者とアプリの known_hosts が存在するのに読めなければ、照合できないことを返す
    /// （読めないファイルに登録された鍵の変化を見落とさないため）。OS 全体の known_hosts は管理者だけが読める場合があるため、
    /// 読めなければログに残して読み飛ばす。UTF-8 でない行があっても、ファイル全体は捨てない。
    ///
    /// 引数: `host`・`port` は接続先、`key` はサーバが示した公開鍵。
    /// 戻り値: 照合の結果。
    pub fn check(&self, host: &str, port: u16, key: &PublicKey) -> HostKeyStatus {
        let lookup = lookup_name(host, port);
        let mut trusted = false;
        let mut changed: Option<(PathBuf, usize)> = None;
        let mut other_types_known = false;
        let files = self
            .read_files
            .iter()
            .map(|file| (file, true))
            .chain(self.optional_files.iter().map(|file| (file, false)));
        for (file, required) in files {
            let text = match fs::read(file) {
                Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
                Err(err) if required => {
                    return HostKeyStatus::Unreadable {
                        file: file.clone(),
                        reason: err.to_string(),
                    };
                }
                Err(err) => {
                    tracing::warn!("known_hosts（{}）を読めません: {err}", file.display());
                    continue;
                }
            };
            for (index, line) in text.lines().enumerate() {
                let Some((marker, hosts, known_key)) = parse_line(line) else {
                    continue;
                };
                if !hosts_match(hosts, &lookup) {
                    continue;
                }
                let same_key = known_key.key_data() == key.key_data();
                match marker {
                    Marker::Revoked if same_key => return HostKeyStatus::Revoked,
                    Marker::Revoked | Marker::CertAuthority => {}
                    Marker::None if same_key => trusted = true,
                    Marker::None if known_key.algorithm() == key.algorithm() => {
                        changed.get_or_insert((file.clone(), index + 1));
                    }
                    Marker::None => other_types_known = true,
                }
            }
        }
        if trusted {
            HostKeyStatus::Trusted
        } else if let Some((file, line)) = changed {
            HostKeyStatus::Changed { file, line }
        } else {
            HostKeyStatus::Unknown { other_types_known }
        }
    }

    /// 承認されたホスト鍵をアプリ専用の known_hosts に追記する。
    ///
    /// 引数: `host`・`port` は接続先、`key` は承認された公開鍵。
    /// 戻り値: 成功時は `()`。
    pub fn learn(&self, host: &str, port: u16, key: &PublicKey) -> AppResult<()> {
        if let Some(parent) = self.app_file.parent() {
            fs::create_dir_all(parent)?;
        }
        let bare = PublicKey::new(key.key_data().clone(), "");
        let encoded = bare
            .to_openssh()
            .map_err(|err| AppError::internal(format!("ホスト鍵を書き出せません: {err}")))?;
        let mut file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.app_file)?;
        writeln!(file, "{} {}", lookup_name(host, port), encoded.trim())?;
        Ok(())
    }
}

/// OS 全体の known_hosts の場所を返す。
///
/// 戻り値: 存在しうるファイルの一覧。
fn global_known_hosts() -> Vec<PathBuf> {
    if cfg!(windows) {
        std::env::var_os("ProgramData")
            .map(|dir| vec![Path::new(&dir).join("ssh").join("ssh_known_hosts")])
            .unwrap_or_default()
    } else {
        vec![PathBuf::from("/etc/ssh/ssh_known_hosts")]
    }
}

/// known_hosts で使う名前を返す。22 番以外は `[host]:port` の形にする。
///
/// 引数: `host`・`port` は接続先。
/// 戻り値: 照合に使う名前。
pub fn lookup_name(host: &str, port: u16) -> String {
    let host = host.to_lowercase();
    if port == DEFAULT_SSH_PORT {
        host
    } else {
        format!("[{host}]:{port}")
    }
}

/// known_hosts の 1 行を解析する。
///
/// 引数: `line` は 1 行。
/// 戻り値: 印（`@revoked` など）、ホスト欄、公開鍵。読めない行は `None`。
fn parse_line(line: &str) -> Option<(Marker, &str, PublicKey)> {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return None;
    }
    let mut fields = trimmed.split_whitespace();
    let mut first = fields.next()?;
    let marker = match first {
        "@revoked" => Marker::Revoked,
        "@cert-authority" => Marker::CertAuthority,
        _ => Marker::None,
    };
    if marker != Marker::None {
        first = fields.next()?;
    }
    let key_type = fields.next()?;
    let key_body = fields.next()?;
    let key = PublicKey::from_openssh(&format!("{key_type} {key_body}")).ok()?;
    Some((marker, first, key))
}

/// ホスト欄（カンマ区切りのパターン、またはハッシュ化された名前）が照合名に当てはまるかを返す。
///
/// 引数: `hosts` はホスト欄、`lookup` は照合名。
/// 戻り値: 当てはまれば `true`。
fn hosts_match(hosts: &str, lookup: &str) -> bool {
    if hosts.starts_with("|1|") {
        return hashed_match(hosts, lookup);
    }
    match_pattern_list(hosts.split(',').map(split_negation), lookup)
}

/// ハッシュ化されたホスト名（`|1|salt|hash`、HMAC-SHA1）と照合する。
///
/// 引数: `entry` はハッシュ化されたホスト欄、`lookup` は照合名。
/// 戻り値: 一致すれば `true`。
fn hashed_match(entry: &str, lookup: &str) -> bool {
    let mut parts = entry.trim_start_matches("|1|").split('|');
    let (Some(salt), Some(hash)) = (parts.next(), parts.next()) else {
        return false;
    };
    let (Ok(salt), Ok(hash)) = (STANDARD.decode(salt), STANDARD.decode(hash)) else {
        return false;
    };
    let Ok(mut mac) = Hmac::<Sha1>::new_from_slice(&salt) else {
        return false;
    };
    mac.update(lookup.as_bytes());
    mac.verify_slice(&hash).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 指定したバイトで埋めた ed25519 公開鍵の OpenSSH 形式を作る。
    ///
    /// 引数: `fill` は鍵本体を埋めるバイト。
    /// 戻り値: `ssh-ed25519 AAAA...` の文字列。
    fn ed25519_line(fill: u8) -> String {
        let mut blob = Vec::new();
        blob.extend_from_slice(&11u32.to_be_bytes());
        blob.extend_from_slice(b"ssh-ed25519");
        blob.extend_from_slice(&32u32.to_be_bytes());
        blob.extend_from_slice(&[fill; 32]);
        format!("ssh-ed25519 {}", STANDARD.encode(blob))
    }

    /// テスト用の公開鍵を作る。
    ///
    /// 引数: `fill` は鍵本体を埋めるバイト。
    /// 戻り値: 公開鍵。
    fn key(fill: u8) -> PublicKey {
        PublicKey::from_openssh(&ed25519_line(fill)).unwrap()
    }

    /// ハッシュ化したホスト欄を作る。
    ///
    /// 引数: `lookup` は照合名。
    /// 戻り値: `|1|salt|hash` の文字列。
    fn hashed(lookup: &str) -> String {
        let salt = [7u8; 20];
        let mut mac = Hmac::<Sha1>::new_from_slice(&salt).unwrap();
        mac.update(lookup.as_bytes());
        format!(
            "|1|{}|{}",
            STANDARD.encode(salt),
            STANDARD.encode(mac.finalize().into_bytes())
        )
    }

    /// known_hosts を書いたファイルで照合役を作る。
    ///
    /// 引数: `dir` は作業ディレクトリ、`content` は利用者の known_hosts の内容。
    /// 戻り値: 照合役。
    fn verifier(dir: &Path, content: &str) -> KnownHostsVerifier {
        let user_file = dir.join("known_hosts");
        fs::write(&user_file, content).unwrap();
        KnownHostsVerifier {
            read_files: vec![user_file, dir.join("app_known_hosts")],
            optional_files: vec![dir.to_path_buf()],
            app_file: dir.join("app_known_hosts"),
        }
    }

    /// 一致・不一致・未登録・ワイルドカード・ポート付きを確かめる。
    #[test]
    fn checks_plain_entries() {
        let dir = tempfile::tempdir().unwrap();
        let content = format!(
            "# comment\nbastion,10.0.0.1 {}\n*.internal,!evil.internal {}\n[db.example.com]:2222 {}\n",
            ed25519_line(1),
            ed25519_line(2),
            ed25519_line(3)
        );
        let v = verifier(dir.path(), &content);
        assert_eq!(v.check("bastion", 22, &key(1)), HostKeyStatus::Trusted);
        assert_eq!(v.check("10.0.0.1", 22, &key(1)), HostKeyStatus::Trusted);
        assert!(matches!(
            v.check("bastion", 22, &key(9)),
            HostKeyStatus::Changed { line: 2, .. }
        ));
        assert_eq!(v.check("app.internal", 22, &key(2)), HostKeyStatus::Trusted);
        assert_eq!(
            v.check("evil.internal", 22, &key(2)),
            HostKeyStatus::Unknown {
                other_types_known: false
            }
        );
        assert_eq!(
            v.check("db.example.com", 2222, &key(3)),
            HostKeyStatus::Trusted
        );
        assert_eq!(
            v.check("db.example.com", 22, &key(3)),
            HostKeyStatus::Unknown {
                other_types_known: false
            }
        );
    }

    /// ハッシュ化したホスト名と `@revoked` を確かめる。
    #[test]
    fn checks_hashed_and_revoked() {
        let dir = tempfile::tempdir().unwrap();
        let content = format!(
            "{} {}\n@revoked * {}\n",
            hashed("[secure.example.com]:2200"),
            ed25519_line(4),
            ed25519_line(5)
        );
        let v = verifier(dir.path(), &content);
        assert_eq!(
            v.check("secure.example.com", 2200, &key(4)),
            HostKeyStatus::Trusted
        );
        assert_eq!(v.check("anything", 22, &key(5)), HostKeyStatus::Revoked);
    }

    /// UTF-8 でない行を含んでいても照合でき、読めないファイルは照合できないと返すことを確かめる。
    #[test]
    fn handles_unreadable_and_non_utf8_files() {
        let dir = tempfile::tempdir().unwrap();
        let user_file = dir.path().join("known_hosts");
        let mut content = b"# \x82\xa0 shift_jis comment\n".to_vec();
        content.extend_from_slice(format!("bastion {}\n", ed25519_line(1)).as_bytes());
        fs::write(&user_file, content).unwrap();
        let v = KnownHostsVerifier {
            read_files: vec![user_file],
            optional_files: Vec::new(),
            app_file: dir.path().join("app_known_hosts"),
        };
        assert_eq!(v.check("bastion", 22, &key(1)), HostKeyStatus::Trusted);

        let unreadable = KnownHostsVerifier {
            read_files: vec![dir.path().to_path_buf()],
            optional_files: Vec::new(),
            app_file: dir.path().join("app_known_hosts"),
        };
        assert!(matches!(
            unreadable.check("bastion", 22, &key(1)),
            HostKeyStatus::Unreadable { .. }
        ));
    }

    /// 承認した鍵をアプリ専用ファイルに追記し、次回から信頼済みになることを確かめる。
    #[test]
    fn learns_new_key() {
        let dir = tempfile::tempdir().unwrap();
        let v = verifier(dir.path(), "");
        assert_eq!(
            v.check("new-host", 2022, &key(6)),
            HostKeyStatus::Unknown {
                other_types_known: false
            }
        );
        v.learn("new-host", 2022, &key(6)).unwrap();
        assert_eq!(v.check("NEW-HOST", 2022, &key(6)), HostKeyStatus::Trusted);
        let written = fs::read_to_string(dir.path().join("app_known_hosts")).unwrap();
        assert!(written.starts_with("[new-host]:2022 ssh-ed25519 "));
    }
}
