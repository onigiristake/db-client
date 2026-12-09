use std::fs;
use std::path::{Path, PathBuf};

use super::pattern::{match_pattern_list, split_negation};
use crate::error::AppResult;

const MAX_INCLUDE_DEPTH: usize = 16;

#[derive(Debug, Clone)]
enum Condition {
    Host(Vec<(String, bool)>),
    Never,
}

impl Condition {
    /// 条件が別名に当てはまるかを返す。
    ///
    /// 引数: `alias` は接続先として指定された Host 名。
    /// 戻り値: 当てはまれば `true`。
    fn matches(&self, alias: &str) -> bool {
        match self {
            Condition::Host(patterns) => match_pattern_list(
                patterns
                    .iter()
                    .map(|(text, negated)| (text.as_str(), *negated)),
                alias,
            ),
            Condition::Never => false,
        }
    }
}

#[derive(Debug, Clone)]
struct Entry {
    conditions: Vec<Condition>,
    keyword: String,
    args: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProxySetting {
    Jump(Vec<String>),
    Command(String),
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ResolvedConfig {
    pub hostname: Option<String>,
    pub port: Option<u16>,
    pub user: Option<String>,
    pub identity_files: Vec<String>,
    pub identities_only: bool,
    pub identity_agent: Option<String>,
    pub proxy: Option<ProxySetting>,
    pub user_known_hosts_files: Vec<String>,
    pub server_alive_interval: Option<u64>,
    pub connect_timeout: Option<u64>,
}

#[derive(Debug, Default)]
pub struct SshConfig {
    entries: Vec<Entry>,
    aliases: Vec<String>,
    warnings: Vec<String>,
}

impl SshConfig {
    /// 利用者の `~/.ssh/config` を読み込む。ファイルがなければ空の設定を返す。
    ///
    /// 引数: `home` はホームディレクトリ。
    /// 戻り値: 解析した設定。
    pub fn load(home: &Path) -> AppResult<Self> {
        let path = home.join(".ssh").join("config");
        if !path.exists() {
            return Ok(Self::default());
        }
        let text = fs::read_to_string(&path)?;
        Ok(Self::parse_str(&text, &path.display().to_string(), home))
    }

    /// 設定の文字列を解析する。
    ///
    /// 引数: `text` は設定の内容、`origin` は警告に出すファイル名、`home` は `Include` の解決に使うホームディレクトリ。
    /// 戻り値: 解析した設定。
    pub fn parse_str(text: &str, origin: &str, home: &Path) -> Self {
        let mut config = Self::default();
        config.parse_text(text, origin, &[], home, 0);
        config
    }

    /// 解析中に見つかった警告（未対応の書き方など）を返す。
    ///
    /// 戻り値: 警告の一覧。
    pub fn warnings(&self) -> &[String] {
        &self.warnings
    }

    /// 接続先として選べる Host 名（ワイルドカードや否定を含まないもの）を返す。
    ///
    /// 戻り値: 記載順の Host 名。
    pub fn host_aliases(&self) -> Vec<String> {
        self.aliases.clone()
    }

    /// Host 名に当てはまる設定をまとめる。OpenSSH と同じく、各項目は最初に見つかった値を使う。
    ///
    /// 引数: `alias` は接続先として指定された Host 名。
    /// 戻り値: トークン展開前の設定値。
    pub fn resolve(&self, alias: &str) -> ResolvedConfig {
        let mut resolved = ResolvedConfig::default();
        let mut seen: Vec<&str> = Vec::new();
        for entry in &self.entries {
            if !entry.conditions.iter().all(|c| c.matches(alias)) {
                continue;
            }
            let keyword = entry.keyword.as_str();
            if keyword == "identityfile" {
                if let Some(path) = entry.args.first() {
                    resolved.identity_files.push(path.clone());
                }
                continue;
            }
            let first_key = if keyword == "proxycommand" || keyword == "proxyjump" {
                "proxy"
            } else {
                keyword
            };
            if seen.contains(&first_key) {
                continue;
            }
            seen.push(first_key);
            apply_keyword(&mut resolved, keyword, &entry.args);
        }
        resolved
    }

    /// 設定の文字列を 1 行ずつ解析し、`Include` は再帰的に読み込む。
    ///
    /// 引数: `text` は内容、`origin` はファイル名、`base` は外側のブロックの条件、`home` はホームディレクトリ、`depth` は `Include` の深さ。
    fn parse_text(
        &mut self,
        text: &str,
        origin: &str,
        base: &[Condition],
        home: &Path,
        depth: usize,
    ) {
        let mut current: Vec<Condition> = base.to_vec();
        for (index, raw_line) in text.lines().enumerate() {
            let line_no = index + 1;
            let Some((keyword, args)) = split_line(raw_line) else {
                continue;
            };
            match keyword.as_str() {
                "host" => {
                    let patterns: Vec<(String, bool)> = args
                        .iter()
                        .map(|arg| {
                            let (text, negated) = split_negation(arg);
                            (text.to_lowercase(), negated)
                        })
                        .collect();
                    if !base.iter().any(|c| matches!(c, Condition::Never)) {
                        for (text, negated) in &patterns {
                            let is_plain = !negated && !text.contains(['*', '?']);
                            if is_plain && !self.aliases.iter().any(|a| a == text) {
                                self.aliases.push(text.clone());
                            }
                        }
                    }
                    current = base.to_vec();
                    current.push(Condition::Host(patterns));
                }
                "match" => {
                    self.warnings.push(format!(
                        "{origin}:{line_no} の Match ブロックは未対応のため読み飛ばしました"
                    ));
                    current = base.to_vec();
                    current.push(Condition::Never);
                }
                "include" => {
                    if depth >= MAX_INCLUDE_DEPTH {
                        self.warnings.push(format!(
                            "{origin}:{line_no} の Include が深すぎるため読み飛ばしました"
                        ));
                        continue;
                    }
                    for arg in &args {
                        self.include(arg, origin, line_no, &current, home, depth);
                    }
                }
                _ => self.entries.push(Entry {
                    conditions: current.clone(),
                    keyword,
                    args,
                }),
            }
        }
    }

    /// `Include` の 1 つの引数を展開し、当てはまるファイルを読み込む。
    ///
    /// 引数: `arg` は Include の引数、`origin`・`line_no` は警告用の位置、`current` は現在のブロックの条件、`home` はホームディレクトリ、`depth` は現在の深さ。
    fn include(
        &mut self,
        arg: &str,
        origin: &str,
        line_no: usize,
        current: &[Condition],
        home: &Path,
        depth: usize,
    ) {
        let path = resolve_include_path(arg, home);
        let pattern = path.to_string_lossy().into_owned();
        let paths = match glob::glob(&pattern) {
            Ok(paths) => paths,
            Err(err) => {
                self.warnings.push(format!(
                    "{origin}:{line_no} の Include のパターンが不正です: {err}"
                ));
                return;
            }
        };
        let mut files: Vec<PathBuf> = paths
            .filter_map(Result::ok)
            .filter(|p| p.is_file())
            .collect();
        files.sort();
        for file in files {
            match fs::read_to_string(&file) {
                Ok(text) => {
                    let file_origin = file.display().to_string();
                    self.parse_text(&text, &file_origin, current, home, depth + 1);
                }
                Err(err) => self
                    .warnings
                    .push(format!("{} を読み込めません: {err}", file.display())),
            }
        }
    }
}

/// `Include` の引数をパスに直す。相対パスは `~/.ssh` を基準にする。
///
/// 引数: `arg` は Include の引数、`home` はホームディレクトリ。
/// 戻り値: 解決したパス（glob を含むことがある）。
fn resolve_include_path(arg: &str, home: &Path) -> PathBuf {
    if let Some(rest) = arg.strip_prefix("~/").or_else(|| arg.strip_prefix("~\\")) {
        return home.join(rest);
    }
    let path = Path::new(arg);
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        home.join(".ssh").join(path)
    }
}

/// 1 つの項目を解析結果へ反映する。
///
/// 引数: `resolved` は反映先、`keyword` は小文字の項目名、`args` は値。
fn apply_keyword(resolved: &mut ResolvedConfig, keyword: &str, args: &[String]) {
    let first = args.first().cloned();
    match keyword {
        "hostname" => resolved.hostname = first,
        "port" => resolved.port = first.and_then(|v| v.parse().ok()),
        "user" => resolved.user = first,
        "identitiesonly" => resolved.identities_only = first.is_some_and(|v| is_yes(&v)),
        "identityagent" => resolved.identity_agent = first,
        "proxyjump" => {
            let joined = args.join(",");
            let hops: Vec<String> = joined
                .split(',')
                .map(str::trim)
                .filter(|hop| !hop.is_empty())
                .map(str::to_owned)
                .collect();
            let is_none = hops.len() == 1 && hops[0].eq_ignore_ascii_case("none");
            resolved.proxy = Some(ProxySetting::Jump(if is_none { Vec::new() } else { hops }));
        }
        "proxycommand" => {
            let command = args.join(" ");
            resolved.proxy = if command.eq_ignore_ascii_case("none") {
                None
            } else {
                Some(ProxySetting::Command(command))
            };
        }
        "userknownhostsfile" => resolved.user_known_hosts_files = args.to_vec(),
        "serveraliveinterval" => {
            resolved.server_alive_interval = first.and_then(|v| v.parse().ok())
        }
        "connecttimeout" => resolved.connect_timeout = first.and_then(|v| v.parse().ok()),
        _ => {}
    }
}

/// `yes`/`true` 系の値かどうかを返す。
///
/// 引数: `value` は設定値。
/// 戻り値: 有効を表す値なら `true`。
fn is_yes(value: &str) -> bool {
    matches!(value.to_ascii_lowercase().as_str(), "yes" | "true")
}

/// 1 行を項目名と値に分ける。`Key Value`・`Key=Value`・二重引用符・行末コメントに対応する。
///
/// 引数: `line` は設定の 1 行。
/// 戻り値: 小文字の項目名と値の並び。空行やコメント行は `None`。
fn split_line(line: &str) -> Option<(String, Vec<String>)> {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return None;
    }
    let key_end = trimmed
        .find(|c: char| c.is_whitespace() || c == '=')
        .unwrap_or(trimmed.len());
    let keyword = trimmed[..key_end].to_ascii_lowercase();
    let mut rest = trimmed[key_end..].trim_start();
    if let Some(stripped) = rest.strip_prefix('=') {
        rest = stripped.trim_start();
    }
    Some((keyword, split_args(rest)))
}

/// 値の部分を空白で区切る。二重引用符で囲んだ部分は 1 つの値として扱う。
///
/// 引数: `text` は項目名より後ろの文字列。
/// 戻り値: 値の並び。
fn split_args(text: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut has_token = false;
    for ch in text.chars() {
        match ch {
            '"' => {
                in_quotes = !in_quotes;
                has_token = true;
            }
            '#' if !in_quotes && !has_token => break,
            c if c.is_whitespace() && !in_quotes => {
                if has_token {
                    args.push(std::mem::take(&mut current));
                    has_token = false;
                }
            }
            c => {
                current.push(c);
                has_token = true;
            }
        }
    }
    if has_token {
        args.push(current);
    }
    args
}

#[cfg(test)]
mod tests {
    use super::*;

    /// テスト用にホームディレクトリなしで解析する。
    ///
    /// 引数: `text` は設定の内容。
    /// 戻り値: 解析した設定。
    fn parse(text: &str) -> SshConfig {
        SshConfig::parse_str(text, "config", Path::new("/home/test"))
    }

    /// 最初に見つかった値が使われ、ワイルドカードの全体設定は後ろでも補完に使われることを確かめる。
    #[test]
    fn first_match_wins() {
        let config = parse(
            "Host bastion\n  HostName 203.0.113.10\n  User admin\n\nHost *\n  User fallback\n  Port 2222\n  ServerAliveInterval 15\n",
        );
        let resolved = config.resolve("bastion");
        assert_eq!(resolved.hostname.as_deref(), Some("203.0.113.10"));
        assert_eq!(resolved.user.as_deref(), Some("admin"));
        assert_eq!(resolved.port, Some(2222));
        assert_eq!(resolved.server_alive_interval, Some(15));
        let other = config.resolve("unknown");
        assert_eq!(other.user.as_deref(), Some("fallback"));
        assert_eq!(config.host_aliases(), vec!["bastion"]);
    }

    /// 最初の Host より前の設定と `Key=Value` の書き方を読めることを確かめる。
    #[test]
    fn global_section_and_equals_syntax() {
        let config = parse("User=global\nConnectTimeout = 7\nHost db\n  HostName=\"10.0.0.5\"\n");
        let resolved = config.resolve("db");
        assert_eq!(resolved.user.as_deref(), Some("global"));
        assert_eq!(resolved.connect_timeout, Some(7));
        assert_eq!(resolved.hostname.as_deref(), Some("10.0.0.5"));
    }

    /// 否定パターンと複数パターンの Host を確かめる。
    #[test]
    fn negated_and_multiple_patterns() {
        let config = parse(
            "Host *.internal !secret.internal\n  User internal\nHost web1 web2\n  Port 2200\n",
        );
        assert_eq!(
            config.resolve("db.internal").user.as_deref(),
            Some("internal")
        );
        assert_eq!(config.resolve("secret.internal").user, None);
        assert_eq!(config.resolve("web2").port, Some(2200));
        assert_eq!(config.host_aliases(), vec!["web1", "web2"]);
    }

    /// Match ブロックを読み飛ばし、その中の値が直前の Host に混ざらないことを確かめる。
    #[test]
    fn match_block_is_skipped() {
        let config = parse(
            "Host a\n  User alice\nMatch host a\n  Port 9999\n  User mallory\nHost b\n  User bob\n",
        );
        let resolved = config.resolve("a");
        assert_eq!(resolved.user.as_deref(), Some("alice"));
        assert_eq!(resolved.port, None);
        assert_eq!(config.resolve("b").user.as_deref(), Some("bob"));
        assert_eq!(config.warnings().len(), 1);
    }

    /// IdentityFile は複数指定を順に積み上げ、ProxyJump と ProxyCommand は先に書いた方を使うことを確かめる。
    #[test]
    fn identity_files_accumulate_and_proxy_first_wins() {
        let config = parse(
            "Host target\n  IdentityFile ~/.ssh/a\n  ProxyJump j1,j2\nHost *\n  IdentityFile ~/.ssh/b\n  ProxyCommand nc %h %p\n",
        );
        let resolved = config.resolve("target");
        assert_eq!(resolved.identity_files, vec!["~/.ssh/a", "~/.ssh/b"]);
        assert_eq!(
            resolved.proxy,
            Some(ProxySetting::Jump(vec!["j1".into(), "j2".into()]))
        );
        let other = config.resolve("other");
        assert_eq!(other.proxy, Some(ProxySetting::Command("nc %h %p".into())));
    }

    /// `ProxyJump none` を「踏み台なし」として扱うことを確かめる。
    #[test]
    fn proxy_jump_none() {
        let config = parse("Host direct\n  ProxyJump none\nHost *\n  ProxyJump bastion\n");
        assert_eq!(
            config.resolve("direct").proxy,
            Some(ProxySetting::Jump(vec![]))
        );
    }

    /// 行末コメントと引用符を正しく扱うことを確かめる。
    #[test]
    fn comments_and_quotes() {
        assert_eq!(
            split_line("  IdentityFile \"/path/with space/key\" # comment"),
            Some(("identityfile".into(), vec!["/path/with space/key".into()]))
        );
        assert_eq!(split_line("# only comment"), None);
        assert_eq!(split_line("   "), None);
    }

    /// Include でファイルを読み込み、Host ブロック内の Include は外側の条件を引き継ぐことを確かめる。
    #[test]
    fn include_files() {
        let home = tempfile::tempdir().unwrap();
        let ssh_dir = home.path().join(".ssh");
        let conf_d = ssh_dir.join("conf.d");
        fs::create_dir_all(&conf_d).unwrap();
        fs::write(
            conf_d.join("10-hosts.conf"),
            "Host included\n  HostName 192.0.2.1\n",
        )
        .unwrap();
        fs::write(ssh_dir.join("scoped"), "Port 2022\n").unwrap();
        let text = "Include conf.d/*.conf\nHost scoped-host\n  Include scoped\n  User scoped\n";
        let config = SshConfig::parse_str(text, "config", home.path());
        assert_eq!(
            config.resolve("included").hostname.as_deref(),
            Some("192.0.2.1")
        );
        let scoped = config.resolve("scoped-host");
        assert_eq!(scoped.port, Some(2022));
        assert_eq!(scoped.user.as_deref(), Some("scoped"));
        assert_eq!(config.resolve("elsewhere").port, None);
        assert_eq!(config.host_aliases(), vec!["included", "scoped-host"]);
    }

    /// Include の相対パスとホーム基準のパスを解決できることを確かめる。
    #[test]
    fn include_path_resolution() {
        let home = Path::new("/home/u");
        assert_eq!(
            resolve_include_path("conf", home),
            PathBuf::from("/home/u/.ssh/conf")
        );
        assert_eq!(
            resolve_include_path("~/x/y", home),
            PathBuf::from("/home/u/x/y")
        );
        assert_eq!(
            resolve_include_path("/etc/ssh/c", home),
            PathBuf::from("/etc/ssh/c")
        );
    }
}
