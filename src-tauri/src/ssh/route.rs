use std::path::{Path, PathBuf};

use serde::Serialize;

use super::config::{ProxySetting, ResolvedConfig, SshConfig};
use crate::config::model::{DEFAULT_SSH_PORT, SshAuth, SshHop};
use crate::error::{AppError, AppResult};

pub const DEFAULT_KEEPALIVE_SECS: u64 = 30;
pub const DEFAULT_CONNECT_TIMEOUT_SECS: u64 = 15;
const MAX_JUMP_DEPTH: usize = 10;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(
    tag = "method",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum HopAuth {
    Auto,
    Agent,
    Key {
        key_path: PathBuf,
        save_passphrase: bool,
    },
    Password {
        save_password: bool,
    },
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RouteHop {
    pub label: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub auth: HopAuth,
    pub identity_files: Vec<PathBuf>,
    pub identities_only: bool,
    pub identity_agent: Option<String>,
    pub known_hosts_files: Vec<PathBuf>,
    pub keepalive_secs: u64,
    pub connect_timeout_secs: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Route {
    pub hops: Vec<RouteHop>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct TokenEnv {
    pub home: PathBuf,
    pub local_user: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct JumpSpec {
    user: Option<String>,
    host: String,
    port: Option<u16>,
}

/// 接続定義の SSH ホップから、実際に接続する順の経路を組み立てる。
/// 1 段目が `~/.ssh/config` の Host なら、その `ProxyJump` も展開する。
///
/// 引数: `hops` は接続定義のホップ、`config` は解析済みの ssh config、`env` はトークン展開用の情報。
/// 戻り値: 接続順のホップと警告。
pub fn build_route(hops: &[SshHop], config: &SshConfig, env: &TokenEnv) -> AppResult<Route> {
    let mut route = Route {
        hops: Vec::new(),
        warnings: Vec::new(),
    };
    for (index, hop) in hops.iter().enumerate() {
        match hop {
            SshHop::Config { alias, .. } => {
                let spec = JumpSpec {
                    user: None,
                    host: alias.trim().to_owned(),
                    port: None,
                };
                let mut stack = Vec::new();
                let expanded = expand_config_host(
                    &spec,
                    config,
                    env,
                    index == 0,
                    0,
                    &mut stack,
                    &mut route.warnings,
                )?;
                route.hops.extend(expanded);
            }
            SshHop::Manual {
                host,
                port,
                user,
                auth,
                ..
            } => route.hops.push(manual_hop(host, *port, user, auth, env)),
        }
    }
    Ok(route)
}

/// 手入力のホップを経路の 1 段に変換する。
///
/// 引数: `host`・`port`・`user` は接続先、`auth` は認証方式、`env` はパス展開用の情報。
/// 戻り値: 経路の 1 段。
fn manual_hop(host: &str, port: u16, user: &str, auth: &SshAuth, env: &TokenEnv) -> RouteHop {
    let auth = match auth {
        SshAuth::Agent => HopAuth::Agent,
        SshAuth::Key {
            key_path,
            save_passphrase,
        } => HopAuth::Key {
            key_path: expand_home(key_path, &env.home),
            save_passphrase: *save_passphrase,
        },
        SshAuth::Password { save_password } => HopAuth::Password {
            save_password: *save_password,
        },
    };
    RouteHop {
        label: host.trim().to_owned(),
        host: host.trim().to_owned(),
        port,
        user: user.trim().to_owned(),
        auth,
        identity_files: Vec::new(),
        identities_only: false,
        identity_agent: None,
        known_hosts_files: default_known_hosts(&env.home),
        keepalive_secs: DEFAULT_KEEPALIVE_SECS,
        connect_timeout_secs: DEFAULT_CONNECT_TIMEOUT_SECS,
    }
}

/// ssh config の Host を経路に展開する。`apply_jump` が真なら `ProxyJump` を OpenSSH と同じ規則で再帰的に展開する。
///
/// 引数: `spec` は接続先の指定、`config` は ssh config、`env` は展開用の情報、`apply_jump` は ProxyJump を使うか、
/// `depth` は再帰の深さ、`stack` は循環検出用の展開中の Host、`warnings` は警告の出力先。
/// 戻り値: 接続順のホップ。
fn expand_config_host(
    spec: &JumpSpec,
    config: &SshConfig,
    env: &TokenEnv,
    apply_jump: bool,
    depth: usize,
    stack: &mut Vec<String>,
    warnings: &mut Vec<String>,
) -> AppResult<Vec<RouteHop>> {
    if depth > MAX_JUMP_DEPTH {
        return Err(AppError::config("ProxyJump の段数が多すぎます"));
    }
    let key = spec.host.to_lowercase();
    if stack.contains(&key) {
        return Err(AppError::config(format!(
            "ProxyJump が循環しています: {} → {}",
            stack.join(" → "),
            spec.host
        )));
    }
    let resolved = config.resolve(&spec.host);
    let hop = config_hop(spec, &resolved, env);
    match (&resolved.proxy, apply_jump) {
        (Some(ProxySetting::Jump(jumps)), true) if !jumps.is_empty() => {
            stack.push(key);
            let mut chain = expand_config_host(
                &parse_jump_spec(&jumps[0])?,
                config,
                env,
                true,
                depth + 1,
                stack,
                warnings,
            )?;
            for jump in &jumps[1..] {
                chain.extend(expand_config_host(
                    &parse_jump_spec(jump)?,
                    config,
                    env,
                    false,
                    depth + 1,
                    stack,
                    warnings,
                )?);
            }
            stack.pop();
            chain.push(hop);
            Ok(chain)
        }
        (Some(ProxySetting::Command(_)), true) => Err(AppError::config(format!(
            "Host {} の ProxyCommand には対応していません。ProxyJump に書き換えるか、踏み台を手入力してください",
            spec.host
        ))),
        (Some(ProxySetting::Jump(jumps)), false) if !jumps.is_empty() => {
            warnings.push(format!(
                "{} の ProxyJump は、前の段を経由して接続するため使いません",
                spec.host
            ));
            Ok(vec![hop])
        }
        (Some(ProxySetting::Command(_)), false) => {
            warnings.push(format!(
                "{} の ProxyCommand は、前の段を経由して接続するため使いません",
                spec.host
            ));
            Ok(vec![hop])
        }
        _ => Ok(vec![hop]),
    }
}

/// ssh config の解析結果から経路の 1 段を作る。
///
/// 引数: `spec` は接続先の指定（ProxyJump の `user@host:port` を含む）、`resolved` は設定値、`env` は展開用の情報。
/// 戻り値: 経路の 1 段。
fn config_hop(spec: &JumpSpec, resolved: &ResolvedConfig, env: &TokenEnv) -> RouteHop {
    let hostname = resolved
        .hostname
        .as_deref()
        .map(|value| expand_hostname(value, &spec.host))
        .unwrap_or_else(|| spec.host.clone());
    let port = spec.port.or(resolved.port).unwrap_or(DEFAULT_SSH_PORT);
    let user = spec
        .user
        .clone()
        .or_else(|| resolved.user.clone())
        .unwrap_or_else(|| env.local_user.clone());
    let tokens = TokenValues {
        alias: &spec.host,
        host: &hostname,
        port,
        remote_user: &user,
    };
    let known_hosts_files = if resolved.user_known_hosts_files.is_empty() {
        default_known_hosts(&env.home)
    } else {
        resolved
            .user_known_hosts_files
            .iter()
            .map(|path| expand_path(path, env, &tokens))
            .collect()
    };
    RouteHop {
        label: spec.host.clone(),
        host: hostname.clone(),
        port,
        user: user.clone(),
        auth: HopAuth::Auto,
        identity_files: resolved
            .identity_files
            .iter()
            .map(|path| expand_path(path, env, &tokens))
            .collect(),
        identities_only: resolved.identities_only,
        identity_agent: resolved.identity_agent.as_deref().map(|agent| {
            if agent.eq_ignore_ascii_case("none") || agent == "SSH_AUTH_SOCK" {
                agent.to_owned()
            } else {
                expand_path(agent, env, &tokens)
                    .to_string_lossy()
                    .into_owned()
            }
        }),
        known_hosts_files,
        keepalive_secs: resolved
            .server_alive_interval
            .filter(|secs| *secs > 0)
            .unwrap_or(DEFAULT_KEEPALIVE_SECS),
        connect_timeout_secs: resolved
            .connect_timeout
            .filter(|secs| *secs > 0)
            .unwrap_or(DEFAULT_CONNECT_TIMEOUT_SECS),
    }
}

/// 既定の known_hosts の場所を返す。
///
/// 引数: `home` はホームディレクトリ。
/// 戻り値: `~/.ssh/known_hosts` と `~/.ssh/known_hosts2`。
pub fn default_known_hosts(home: &Path) -> Vec<PathBuf> {
    let ssh_dir = home.join(".ssh");
    vec![ssh_dir.join("known_hosts"), ssh_dir.join("known_hosts2")]
}

/// `ProxyJump` の 1 要素（`[user@]host[:port]` または `ssh://` 形式）を解析する。
///
/// 引数: `raw` は ProxyJump の 1 要素。
/// 戻り値: 解析した接続先の指定。
fn parse_jump_spec(raw: &str) -> AppResult<JumpSpec> {
    let text = raw.trim().strip_prefix("ssh://").unwrap_or(raw.trim());
    let (user, rest) = match text.rsplit_once('@') {
        Some((user, rest)) => (Some(user.to_owned()), rest),
        None => (None, text),
    };
    let (host, port) = if let Some(inner) = rest.strip_prefix('[') {
        let (host, after) = inner
            .split_once(']')
            .ok_or_else(|| AppError::config(format!("ProxyJump の書式が不正です: {raw}")))?;
        let port = match after.strip_prefix(':') {
            Some(port) => Some(parse_port(port, raw)?),
            None => None,
        };
        (host.to_owned(), port)
    } else if rest.matches(':').count() == 1 {
        let (host, port) = rest.split_once(':').unwrap_or((rest, ""));
        (host.to_owned(), Some(parse_port(port, raw)?))
    } else {
        (rest.to_owned(), None)
    };
    if host.is_empty() {
        return Err(AppError::config(format!(
            "ProxyJump の書式が不正です: {raw}"
        )));
    }
    Ok(JumpSpec { user, host, port })
}

/// ポート番号の文字列を数値に直す。
///
/// 引数: `text` はポート番号、`raw` はエラー表示用の元の文字列。
/// 戻り値: ポート番号。
fn parse_port(text: &str, raw: &str) -> AppResult<u16> {
    text.parse::<u16>()
        .ok()
        .filter(|port| *port > 0)
        .ok_or_else(|| AppError::config(format!("ProxyJump のポート番号が不正です: {raw}")))
}

struct TokenValues<'a> {
    alias: &'a str,
    host: &'a str,
    port: u16,
    remote_user: &'a str,
}

/// `HostName` の `%h` と `%%` を展開する。
///
/// 引数: `value` は HostName の値、`alias` は指定された Host 名。
/// 戻り値: 展開後のホスト名。
fn expand_hostname(value: &str, alias: &str) -> String {
    let mut out = String::new();
    let mut chars = value.chars();
    while let Some(ch) = chars.next() {
        if ch != '%' {
            out.push(ch);
            continue;
        }
        match chars.next() {
            Some('h') => out.push_str(alias),
            Some('%') => out.push('%'),
            Some(other) => {
                out.push('%');
                out.push(other);
            }
            None => out.push('%'),
        }
    }
    out
}

/// パスの `%d` `%h` `%p` `%r` `%u` `%n` `%%` と先頭の `~` を展開する。
///
/// 引数: `value` は設定値、`env` はホームとローカルユーザー、`tokens` は接続先の値。
/// 戻り値: 展開後のパス。
fn expand_path(value: &str, env: &TokenEnv, tokens: &TokenValues<'_>) -> PathBuf {
    let home = env.home.to_string_lossy();
    let mut out = String::new();
    let mut chars = value.chars();
    while let Some(ch) = chars.next() {
        if ch != '%' {
            out.push(ch);
            continue;
        }
        match chars.next() {
            Some('d') => out.push_str(&home),
            Some('h') => out.push_str(tokens.host),
            Some('p') => out.push_str(&tokens.port.to_string()),
            Some('r') => out.push_str(tokens.remote_user),
            Some('u') => out.push_str(&env.local_user),
            Some('n') => out.push_str(tokens.alias),
            Some('%') => out.push('%'),
            Some(other) => {
                out.push('%');
                out.push(other);
            }
            None => out.push('%'),
        }
    }
    expand_home(&out, &env.home)
}

/// 先頭の `~` をホームディレクトリに置き換える。
///
/// 引数: `value` はパス、`home` はホームディレクトリ。
/// 戻り値: 展開後のパス。
pub fn expand_home(value: &str, home: &Path) -> PathBuf {
    let value = value.trim();
    if value == "~" {
        return home.to_path_buf();
    }
    match value
        .strip_prefix("~/")
        .or_else(|| value.strip_prefix("~\\"))
    {
        Some(rest) => home.join(rest),
        None => PathBuf::from(value),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// テスト用の展開情報を返す。
    ///
    /// 戻り値: ホーム `/home/me`、ローカルユーザー `me`。
    fn env() -> TokenEnv {
        TokenEnv {
            home: PathBuf::from("/home/me"),
            local_user: "me".into(),
        }
    }

    /// テスト用の config ホップを作る。
    ///
    /// 引数: `alias` は Host 名。
    /// 戻り値: ホップ。
    fn config_hop_of(alias: &str) -> SshHop {
        SshHop::Config {
            id: "h".into(),
            alias: alias.into(),
        }
    }

    /// 経路のラベルだけを取り出す。
    ///
    /// 引数: `route` は経路。
    /// 戻り値: ラベルの並び。
    fn labels(route: &Route) -> Vec<String> {
        route.hops.iter().map(|hop| hop.label.clone()).collect()
    }

    /// ProxyJump を再帰的に展開し、OpenSSH と同じ順になることを確かめる。
    #[test]
    fn expands_proxy_jump_recursively() {
        let config = SshConfig::parse_str(
            "Host target\n  HostName 10.0.2.5\n  ProxyJump hop2\nHost hop2\n  HostName 10.0.1.5\n  User ops\n  ProxyJump hop1\nHost hop1\n  HostName 203.0.113.1\n  Port 2222\n",
            "config",
            Path::new("/home/me"),
        );
        let route = build_route(&[config_hop_of("target")], &config, &env()).unwrap();
        assert_eq!(labels(&route), vec!["hop1", "hop2", "target"]);
        assert_eq!(route.hops[0].host, "203.0.113.1");
        assert_eq!(route.hops[0].port, 2222);
        assert_eq!(route.hops[0].user, "me");
        assert_eq!(route.hops[1].user, "ops");
        assert_eq!(route.hops[2].host, "10.0.2.5");
    }

    /// カンマ区切りの ProxyJump では、2 つ目以降の踏み台自身の ProxyJump を使わないことを確かめる。
    #[test]
    fn multi_jump_ignores_later_proxy_jump() {
        let config = SshConfig::parse_str(
            "Host target\n  ProxyJump admin@j1:2200,j2\nHost j2\n  ProxyJump other\n",
            "config",
            Path::new("/home/me"),
        );
        let route = build_route(&[config_hop_of("target")], &config, &env()).unwrap();
        assert_eq!(labels(&route), vec!["j1", "j2", "target"]);
        assert_eq!(route.hops[0].user, "admin");
        assert_eq!(route.hops[0].port, 2200);
        assert_eq!(route.warnings.len(), 1);
    }

    /// 循環する ProxyJump をエラーにすることを確かめる。
    #[test]
    fn detects_cycle() {
        let config = SshConfig::parse_str(
            "Host a\n  ProxyJump b\nHost b\n  ProxyJump a\n",
            "config",
            Path::new("/home/me"),
        );
        let err = build_route(&[config_hop_of("a")], &config, &env()).unwrap_err();
        assert!(err.message.contains("循環"));
    }

    /// 1 段目の ProxyCommand はエラーにすることを確かめる。
    #[test]
    fn proxy_command_is_rejected() {
        let config = SshConfig::parse_str(
            "Host p\n  ProxyCommand nc %h %p\n",
            "config",
            Path::new("/home/me"),
        );
        assert!(build_route(&[config_hop_of("p")], &config, &env()).is_err());
    }

    /// 手入力のホップと config のホップを組み合わせられることを確かめる。
    #[test]
    fn manual_and_config_hops() {
        let config = SshConfig::parse_str(
            "Host inner\n  HostName 10.9.9.9\n  ProxyJump ignored\n",
            "config",
            Path::new("/home/me"),
        );
        let hops = vec![
            SshHop::Manual {
                id: "m".into(),
                host: "bastion.example.com".into(),
                port: 22,
                user: "ec2-user".into(),
                auth: SshAuth::Key {
                    key_path: "~/.ssh/id_ed25519".into(),
                    save_passphrase: false,
                },
            },
            config_hop_of("inner"),
        ];
        let route = build_route(&hops, &config, &env()).unwrap();
        assert_eq!(labels(&route), vec!["bastion.example.com", "inner"]);
        assert_eq!(
            route.hops[0].auth,
            HopAuth::Key {
                key_path: PathBuf::from("/home/me/.ssh/id_ed25519"),
                save_passphrase: false
            }
        );
        assert_eq!(route.warnings.len(), 1);
    }

    /// IdentityFile と UserKnownHostsFile のトークンを展開することを確かめる。
    #[test]
    fn expands_tokens() {
        let config = SshConfig::parse_str(
            "Host t\n  HostName %h.example.com\n  User deploy\n  Port 2022\n  IdentityFile ~/.ssh/%r@%h-%p\n  UserKnownHostsFile %d/.ssh/kh_%n %%literal\n",
            "config",
            Path::new("/home/me"),
        );
        let route = build_route(&[config_hop_of("t")], &config, &env()).unwrap();
        let hop = &route.hops[0];
        assert_eq!(hop.host, "t.example.com");
        assert_eq!(
            hop.identity_files,
            vec![PathBuf::from("/home/me/.ssh/deploy@t.example.com-2022")]
        );
        assert_eq!(
            hop.known_hosts_files,
            vec![
                PathBuf::from("/home/me/.ssh/kh_t"),
                PathBuf::from("%literal")
            ]
        );
    }

    /// ProxyJump の各書式を解析できることを確かめる。
    #[test]
    fn parses_jump_specs() {
        assert_eq!(
            parse_jump_spec("user@host:2222").unwrap(),
            JumpSpec {
                user: Some("user".into()),
                host: "host".into(),
                port: Some(2222)
            }
        );
        assert_eq!(
            parse_jump_spec("ssh://[::1]:22").unwrap(),
            JumpSpec {
                user: None,
                host: "::1".into(),
                port: Some(22)
            }
        );
        assert_eq!(parse_jump_spec("bastion").unwrap().port, None);
        assert!(parse_jump_spec("host:notaport").is_err());
    }

    /// Windows 形式のホーム展開を確かめる。
    #[test]
    fn expands_windows_home() {
        let home = PathBuf::from("C:\\Users\\me");
        assert_eq!(
            expand_home("~\\.ssh\\id_rsa", &home),
            home.join(".ssh\\id_rsa")
        );
    }
}
