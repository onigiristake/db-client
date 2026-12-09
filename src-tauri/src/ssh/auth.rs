use std::path::{Path, PathBuf};
use std::sync::Arc;

use russh::client::{AuthResult, Handle, KeyboardInteractiveAuthResponse};
use russh::keys::agent::AgentIdentity;
use russh::keys::agent::client::{AgentClient, AgentStream};
use russh::keys::{HashAlg, PrivateKey, PrivateKeyWithHashAlg, PublicKey};
use russh::{MethodKind, MethodSet};

use super::route::{HopAuth, RouteHop};
use super::tunnel::ClientHandler;
use crate::error::{AppError, AppResult, ErrorKind};
use crate::prompt::{KbdPrompt, PromptHub, PromptRequest, PromptResponse};
use crate::secrets::{self, SecretKey};

const MAX_SECRET_ATTEMPTS: usize = 3;
const MAX_KBD_ROUNDS: usize = 10;
const MAX_AUTH_STAGES: usize = 3;
const DEFAULT_IDENTITY_FILES: [&str; 3] = ["id_ed25519", "id_ecdsa", "id_rsa"];
#[cfg(windows)]
const WINDOWS_AGENT_PIPE: &str = r"\\.\pipe\openssh-ssh-agent";
#[cfg(windows)]
const AGENT_HINT: &str = "Windows の「OpenSSH Authentication Agent」サービスか Pageant を起動し、ssh-add で鍵を登録してください";
#[cfg(not(windows))]
const AGENT_HINT: &str = "SSH_AUTH_SOCK と ssh-add -l で鍵の登録を確認してください";

type DynAgent = AgentClient<Box<dyn AgentStream + Send + Unpin + 'static>>;

pub struct AuthEnv<'a> {
    pub prompts: &'a PromptHub,
    pub context: &'a str,
    pub home: &'a Path,
}

struct ObtainedSecret {
    value: String,
    save: bool,
    from_store: bool,
}

enum Outcome {
    Success,
    Partial(MethodSet),
    Failed,
}

#[derive(Default)]
struct RsaHashCache {
    value: Option<Option<HashAlg>>,
}

impl RsaHashCache {
    /// RSA 鍵で署名するときのハッシュを返す。最初に必要になったときだけサーバに問い合わせる。
    ///
    /// 引数: `handle` はセッション、`key_is_rsa` は使う鍵が RSA か。
    /// 戻り値: RSA 鍵ならハッシュ（分からなければ SHA-256）、それ以外は `None`。
    async fn get(&mut self, handle: &Handle<ClientHandler>, key_is_rsa: bool) -> Option<HashAlg> {
        if !key_is_rsa {
            return None;
        }
        if let Some(value) = self.value {
            return value;
        }
        let value = match handle.best_supported_rsa_hash().await {
            Ok(Some(hash)) => hash,
            _ => Some(HashAlg::Sha256),
        };
        self.value = Some(value);
        value
    }
}

/// russh の認証結果を、成功・追加の認証が必要・失敗のいずれかにまとめる。
///
/// 引数: `result` は認証結果。
/// 戻り値: まとめた結果。
fn outcome_of(result: AuthResult) -> Outcome {
    match result {
        AuthResult::Success => Outcome::Success,
        AuthResult::Failure {
            remaining_methods,
            partial_success: true,
        } => Outcome::Partial(remaining_methods),
        AuthResult::Failure { .. } => Outcome::Failed,
    }
}

/// ホップの設定に従って SSH の認証を行う。二要素認証のように追加の認証を求められたら（partial success）、
/// サーバが示す残りの方式（パスワード・キーボードインタラクティブ）で続ける。
///
/// 引数: `handle` は接続済みのセッション、`hop` は経路の 1 段、`env` は確認ダイアログとホームディレクトリ。
/// 戻り値: 認証に成功すれば `()`、すべての方式で失敗すれば `Auth` のエラー。
pub async fn authenticate(
    handle: &mut Handle<ClientHandler>,
    hop: &RouteHop,
    env: &AuthEnv<'_>,
) -> AppResult<()> {
    let mut methods = match handle.authenticate_none(&hop.user).await? {
        AuthResult::Success => return Ok(()),
        AuthResult::Failure {
            remaining_methods, ..
        } => remaining_methods,
    };
    let mut rsa = RsaHashCache::default();
    for stage in 0..MAX_AUTH_STAGES {
        let outcome = if stage == 0 {
            first_stage(handle, hop, &methods, &mut rsa, env).await?
        } else {
            try_password(handle, hop, &methods, false, false, env).await?
        };
        match outcome {
            Outcome::Success => return Ok(()),
            Outcome::Partial(remaining) => methods = remaining,
            Outcome::Failed => break,
        }
    }
    Err(AppError::auth(format!(
        "{}@{} の認証に失敗しました（サーバが受け付ける方式: {}）",
        hop.user,
        hop.label,
        describe_methods(&methods)
    )))
}

/// 1 段目の認証を、ホップに設定された方式で試す。
///
/// 引数: `handle` はセッション、`hop` は経路の 1 段、`methods` はサーバが受け付ける方式、`rsa` は RSA 署名のハッシュ、`env` は確認ダイアログなど。
/// 戻り値: 認証の結果。
async fn first_stage(
    handle: &mut Handle<ClientHandler>,
    hop: &RouteHop,
    methods: &MethodSet,
    rsa: &mut RsaHashCache,
    env: &AuthEnv<'_>,
) -> AppResult<Outcome> {
    match &hop.auth {
        HopAuth::Agent => {
            let (outcome, tried) = try_agent(handle, hop, None, rsa).await?;
            if matches!(outcome, Outcome::Failed) && tried.is_empty() {
                return Err(AppError::auth(format!(
                    "{}@{} の認証に ssh-agent を使えません。ssh-agent が起動していないか、鍵が登録されていません（{}）",
                    hop.user, hop.label, AGENT_HINT
                )));
            }
            Ok(outcome)
        }
        HopAuth::Key {
            key_path,
            save_passphrase,
        } => try_key_file(handle, hop, key_path, true, *save_passphrase, rsa, env).await,
        HopAuth::Password { save_password } => {
            try_password(handle, hop, methods, true, *save_password, env).await
        }
        HopAuth::Auto => try_auto(handle, hop, methods, rsa, env).await,
    }
}

/// ssh config 由来のホップで、OpenSSH と同じ順（agent → 鍵ファイル → パスワード）に試す。
/// agent で試した鍵と同じ鍵ファイルは試さない。鍵ファイルのパスフレーズ入力を取り消した場合は次の候補へ進む。
///
/// 引数: `handle` はセッション、`hop` は経路の 1 段、`methods` はサーバが受け付ける方式、`rsa` は RSA 署名のハッシュ、`env` は確認ダイアログなど。
/// 戻り値: 認証の結果。
async fn try_auto(
    handle: &mut Handle<ClientHandler>,
    hop: &RouteHop,
    methods: &MethodSet,
    rsa: &mut RsaHashCache,
    env: &AuthEnv<'_>,
) -> AppResult<Outcome> {
    if methods.contains(&MethodKind::PublicKey) {
        let candidates: Vec<(PathBuf, Option<PublicKey>)> = identity_candidates(hop, env.home)
            .into_iter()
            .map(|path| {
                let public = load_public_key_of(&path);
                (path, public)
            })
            .collect();
        let agent_disabled = hop
            .identity_agent
            .as_deref()
            .is_some_and(|agent| agent.eq_ignore_ascii_case("none"));
        let mut agent_keys = Vec::new();
        if !agent_disabled {
            let filter: Option<Vec<PublicKey>> = hop.identities_only.then(|| {
                candidates
                    .iter()
                    .filter_map(|(_, key)| key.clone())
                    .collect()
            });
            if filter.as_ref().is_none_or(|keys| !keys.is_empty()) {
                let (outcome, tried) = try_agent(handle, hop, filter.as_deref(), rsa).await?;
                if !matches!(outcome, Outcome::Failed) {
                    return Ok(outcome);
                }
                agent_keys = tried;
            }
        }
        for (path, public) in &candidates {
            let already_tried = public.as_ref().is_some_and(|public| {
                agent_keys
                    .iter()
                    .any(|tried| tried.key_data() == public.key_data())
            });
            if already_tried {
                continue;
            }
            let outcome = try_key_file(handle, hop, path, false, false, rsa, env).await?;
            if !matches!(outcome, Outcome::Failed) {
                return Ok(outcome);
            }
        }
    }
    try_password(handle, hop, methods, false, false, env).await
}

/// 使う鍵ファイルの候補を返す。指定がなければ `~/.ssh` の既定の鍵のうち存在するもの。
///
/// 引数: `hop` は経路の 1 段、`home` はホームディレクトリ。
/// 戻り値: 鍵ファイルのパス。
fn identity_candidates(hop: &RouteHop, home: &Path) -> Vec<PathBuf> {
    if !hop.identity_files.is_empty() {
        return hop.identity_files.clone();
    }
    DEFAULT_IDENTITY_FILES
        .iter()
        .map(|name| home.join(".ssh").join(name))
        .filter(|path| path.exists())
        .collect()
}

/// 鍵ファイルに対応する `.pub` ファイルから公開鍵を読む。
///
/// 引数: `path` は鍵ファイルのパス。
/// 戻り値: 読めた公開鍵。`.pub` がなければ `None`。
fn load_public_key_of(path: &Path) -> Option<PublicKey> {
    let mut pub_path = path.to_path_buf().into_os_string();
    pub_path.push(".pub");
    russh::keys::load_public_key(PathBuf::from(pub_path)).ok()
}

/// ssh-agent に接続する（macOS は `SSH_AUTH_SOCK` か `IdentityAgent`）。
///
/// 引数: `identity_agent` は ssh config の `IdentityAgent`。
/// 戻り値: 接続できれば agent のクライアント。
#[cfg(unix)]
async fn connect_agent(identity_agent: Option<&str>) -> Option<DynAgent> {
    let result = match identity_agent {
        Some(agent) if agent.eq_ignore_ascii_case("none") => return None,
        Some(agent) if agent != "SSH_AUTH_SOCK" => AgentClient::connect_uds(agent).await,
        _ => AgentClient::connect_env().await,
    };
    match result {
        Ok(client) => Some(client.dynamic()),
        Err(err) => {
            tracing::debug!("ssh-agent に接続できません: {err}");
            None
        }
    }
}

/// ssh-agent に接続する（Windows は OpenSSH の名前付きパイプ、だめなら Pageant）。
///
/// 引数: `identity_agent` は ssh config の `IdentityAgent`。
/// 戻り値: 接続できれば agent のクライアント。
#[cfg(windows)]
async fn connect_agent(identity_agent: Option<&str>) -> Option<DynAgent> {
    let pipe = match identity_agent {
        Some(agent) if agent.eq_ignore_ascii_case("none") => return None,
        Some(agent) if agent != "SSH_AUTH_SOCK" => agent.to_owned(),
        _ => WINDOWS_AGENT_PIPE.to_owned(),
    };
    match AgentClient::connect_named_pipe(&pipe).await {
        Ok(client) => return Some(client.dynamic()),
        Err(err) => tracing::debug!("OpenSSH の ssh-agent に接続できません: {err}"),
    }
    match AgentClient::connect_pageant().await {
        Ok(client) => Some(client.dynamic()),
        Err(err) => {
            tracing::debug!("Pageant に接続できません: {err}");
            None
        }
    }
}

/// ssh-agent が持つ鍵で順に認証を試す。
///
/// 引数: `handle` はセッション、`hop` は経路の 1 段、`filter` は使ってよい公開鍵（`IdentitiesOnly` 用）、`rsa` は RSA 署名のハッシュ。
/// 戻り値: 認証の結果と、試した公開鍵。agent が使えなければ失敗扱い。
async fn try_agent(
    handle: &mut Handle<ClientHandler>,
    hop: &RouteHop,
    filter: Option<&[PublicKey]>,
    rsa: &mut RsaHashCache,
) -> AppResult<(Outcome, Vec<PublicKey>)> {
    let mut tried = Vec::new();
    let Some(mut agent) = connect_agent(hop.identity_agent.as_deref()).await else {
        return Ok((Outcome::Failed, tried));
    };
    let identities = match agent.request_identities().await {
        Ok(identities) => identities,
        Err(err) => {
            tracing::warn!("ssh-agent から鍵の一覧を取得できません: {err}");
            return Ok((Outcome::Failed, tried));
        }
    };
    for identity in identities {
        let AgentIdentity::PublicKey { key, .. } = identity else {
            continue;
        };
        if let Some(allowed) = filter
            && !allowed
                .iter()
                .any(|allowed| allowed.key_data() == key.key_data())
        {
            continue;
        }
        let hash = rsa.get(handle, key.algorithm().is_rsa()).await;
        tried.push(key.clone());
        match handle
            .authenticate_publickey_with(&hop.user, key, hash, &mut agent)
            .await
        {
            Ok(result) => {
                let outcome = outcome_of(result);
                if !matches!(outcome, Outcome::Failed) {
                    return Ok((outcome, tried));
                }
            }
            Err(err) => tracing::debug!("ssh-agent の鍵で署名できません: {err}"),
        }
    }
    Ok((Outcome::Failed, tried))
}

/// 鍵ファイルで認証を試す。暗号化されていればパスフレーズをキーチェーンか入力で得る。
///
/// 引数: `handle` はセッション、`hop` は経路の 1 段、`path` は鍵ファイル、`explicit` は利用者が明示した鍵か、
/// `save_default` はパスフレーズを保存する既定値、`rsa` は RSA 署名のハッシュ、`env` は確認ダイアログなど。
/// 戻り値: 認証の結果。明示していない鍵が使えなかった場合は失敗扱い。
async fn try_key_file(
    handle: &mut Handle<ClientHandler>,
    hop: &RouteHop,
    path: &Path,
    explicit: bool,
    save_default: bool,
    rsa: &mut RsaHashCache,
    env: &AuthEnv<'_>,
) -> AppResult<Outcome> {
    if !path.exists() {
        if explicit {
            return Err(AppError::auth(format!(
                "鍵ファイルが見つかりません: {}",
                path.display()
            )));
        }
        return Ok(Outcome::Failed);
    }
    let key = match load_key(path, explicit, save_default, env).await {
        Ok(Some(key)) => key,
        Ok(None) => return Ok(Outcome::Failed),
        Err(err) if !explicit && matches!(err.kind, ErrorKind::Cancelled | ErrorKind::Auth) => {
            tracing::info!(
                "鍵ファイル {} を使わずに次の方式へ進みます: {err}",
                path.display()
            );
            return Ok(Outcome::Failed);
        }
        Err(err) => return Err(err),
    };
    let hash = rsa.get(handle, key.algorithm().is_rsa()).await;
    let result = handle
        .authenticate_publickey(&hop.user, PrivateKeyWithHashAlg::new(Arc::new(key), hash))
        .await?;
    Ok(outcome_of(result))
}

/// 鍵ファイルを読み込む。暗号化されていればパスフレーズを求め、成功したら必要に応じてキーチェーンに保存する。
///
/// 引数: `path` は鍵ファイル、`explicit` は利用者が明示した鍵か、`save_default` は保存の既定値、`env` は確認ダイアログなど。
/// 戻り値: 読み込めた秘密鍵。読めない形式で明示指定でなければ `None`。入力の取り消しは `Cancelled`、
/// パスフレーズを規定回数まちがえたら `Auth` のエラー。
async fn load_key(
    path: &Path,
    explicit: bool,
    save_default: bool,
    env: &AuthEnv<'_>,
) -> AppResult<Option<PrivateKey>> {
    match read_key(path, None).await? {
        Ok(key) => return Ok(Some(key)),
        Err(russh::keys::Error::KeyIsEncrypted) => {}
        Err(err) if explicit => {
            return Err(AppError::auth(format!(
                "鍵ファイルを読み込めません（{}）: {err}",
                path.display()
            )));
        }
        Err(err) => {
            tracing::warn!("鍵ファイルを読み込めません（{}）: {err}", path.display());
            return Ok(None);
        }
    }
    let secret_key = SecretKey::KeyPassphrase {
        key_path: path.display().to_string(),
    };
    let mut stored = read_stored_secret(&secret_key).await;
    let mut attempt = 0;
    while attempt < MAX_SECRET_ATTEMPTS {
        let obtained = match stored.take() {
            Some(value) => ObtainedSecret {
                value,
                save: false,
                from_store: true,
            },
            None => {
                attempt += 1;
                let retry_note = if attempt > 1 {
                    "（前回の入力が違っていました）"
                } else {
                    ""
                };
                let skip_note = if explicit {
                    ""
                } else {
                    "\nこの鍵を使わない場合はキャンセルしてください。"
                };
                ask_secret(
                    env,
                    "鍵のパスフレーズ",
                    format!(
                        "{} のパスフレーズを入力してください{retry_note}{skip_note}",
                        path.display()
                    ),
                    save_default,
                )
                .await?
            }
        };
        match read_key(path, Some(obtained.value.clone())).await? {
            Ok(key) => {
                if obtained.save {
                    store_secret(secret_key, obtained.value).await;
                }
                return Ok(Some(key));
            }
            Err(_) if obtained.from_store => {
                forget_secret(secret_key.clone()).await;
            }
            Err(_) => {}
        }
    }
    Err(AppError::auth(format!(
        "{} のパスフレーズが違います",
        path.display()
    )))
}

/// 鍵ファイルの読み込みを別スレッドで行う。
///
/// 引数: `path` は鍵ファイル、`passphrase` はパスフレーズ。
/// 戻り値: 読み込みの結果（外側はスレッドの失敗、内側は鍵の読み込みの結果）。
async fn read_key(
    path: &Path,
    passphrase: Option<String>,
) -> AppResult<Result<PrivateKey, russh::keys::Error>> {
    let path = path.to_path_buf();
    Ok(tokio::task::spawn_blocking(move || {
        russh::keys::load_secret_key(&path, passphrase.as_deref())
    })
    .await?)
}

/// パスワード認証（必要ならキーボードインタラクティブ）を試す。
/// パスワード方式を指定したホップでは、キーボードインタラクティブしか受け付けないサーバにも、
/// キーチェーンか入力で得たパスワードで答える。それ以外ではサーバの質問をそのまま利用者に尋ねる。
///
/// 引数: `handle` はセッション、`hop` は経路の 1 段、`methods` はサーバが受け付ける方式、
/// `password_mode` はパスワード方式を指定したホップか、`save_default` は保存の既定値、`env` は確認ダイアログなど。
/// 戻り値: 認証の結果。どちらの方式も受け付けられていなければ失敗扱い。
async fn try_password(
    handle: &mut Handle<ClientHandler>,
    hop: &RouteHop,
    methods: &MethodSet,
    password_mode: bool,
    save_default: bool,
    env: &AuthEnv<'_>,
) -> AppResult<Outcome> {
    let password_allowed = methods.contains(&MethodKind::Password);
    let kbd_allowed = methods.contains(&MethodKind::KeyboardInteractive);
    if !password_allowed && !kbd_allowed {
        return Ok(Outcome::Failed);
    }
    if !password_allowed && !password_mode {
        return keyboard_interactive(handle, hop, None, env).await;
    }
    let secret_key = SecretKey::SshPassword {
        user: hop.user.clone(),
        host: hop.host.clone(),
        port: hop.port,
    };
    let mut stored = read_stored_secret(&secret_key).await;
    let mut attempt = 0;
    while attempt < MAX_SECRET_ATTEMPTS {
        let obtained = match stored.take() {
            Some(value) => ObtainedSecret {
                value,
                save: false,
                from_store: true,
            },
            None => {
                attempt += 1;
                let retry_note = if attempt > 1 {
                    "（前回の入力では認証できませんでした）"
                } else {
                    ""
                };
                ask_secret(
                    env,
                    "SSH のパスワード",
                    format!(
                        "{}@{} のパスワードを入力してください{retry_note}",
                        hop.user, hop.label
                    ),
                    save_default,
                )
                .await?
            }
        };
        let mut outcome = if password_allowed {
            outcome_of(
                handle
                    .authenticate_password(&hop.user, obtained.value.clone())
                    .await?,
            )
        } else {
            Outcome::Failed
        };
        if matches!(outcome, Outcome::Failed) && kbd_allowed {
            outcome = keyboard_interactive(handle, hop, Some(obtained.value.clone()), env).await?;
        }
        if !matches!(outcome, Outcome::Failed) {
            if obtained.save {
                store_secret(secret_key, obtained.value).await;
            }
            return Ok(outcome);
        }
        if obtained.from_store {
            forget_secret(secret_key.clone()).await;
        }
    }
    Ok(Outcome::Failed)
}

/// キーボードインタラクティブ認証を行う。入力を隠す質問が 1 つだけなら手元のパスワードで答え、それ以外は利用者に尋ねる。
///
/// 引数: `handle` はセッション、`hop` は経路の 1 段、`password` は最初の隠し入力に使うパスワード、`env` は確認ダイアログなど。
/// 戻り値: 認証の結果。
async fn keyboard_interactive(
    handle: &mut Handle<ClientHandler>,
    hop: &RouteHop,
    password: Option<String>,
    env: &AuthEnv<'_>,
) -> AppResult<Outcome> {
    let mut password = password;
    let mut response = handle
        .authenticate_keyboard_interactive_start(&hop.user, None::<String>)
        .await?;
    for _ in 0..MAX_KBD_ROUNDS {
        match response {
            KeyboardInteractiveAuthResponse::Success => return Ok(Outcome::Success),
            KeyboardInteractiveAuthResponse::Failure {
                remaining_methods,
                partial_success: true,
            } => return Ok(Outcome::Partial(remaining_methods)),
            KeyboardInteractiveAuthResponse::Failure { .. } => return Ok(Outcome::Failed),
            KeyboardInteractiveAuthResponse::InfoRequest {
                name,
                instructions,
                prompts,
            } => {
                let answers = if prompts.is_empty() {
                    Vec::new()
                } else if prompts.len() == 1 && !prompts[0].echo && password.is_some() {
                    vec![password.take().unwrap_or_default()]
                } else {
                    let request = PromptRequest::KeyboardInteractive {
                        host: format!("{}@{}", hop.user, hop.label),
                        name,
                        instructions,
                        prompts: prompts
                            .iter()
                            .map(|p| KbdPrompt {
                                prompt: p.prompt.clone(),
                                echo: p.echo,
                            })
                            .collect(),
                    };
                    match env.prompts.ask(env.context, request).await? {
                        PromptResponse::KeyboardInteractive { answers }
                            if answers.len() == prompts.len() =>
                        {
                            answers
                        }
                        _ => return Err(AppError::cancelled()),
                    }
                };
                response = handle
                    .authenticate_keyboard_interactive_respond(answers)
                    .await?;
            }
        }
    }
    Ok(Outcome::Failed)
}

/// 利用者にパスワードやパスフレーズを尋ねる。
///
/// 引数: `env` は確認ダイアログなど、`title` は見出し、`message` は説明、`save_default` は保存の既定値。
/// 戻り値: 入力された値と保存の希望。
async fn ask_secret(
    env: &AuthEnv<'_>,
    title: &str,
    message: String,
    save_default: bool,
) -> AppResult<ObtainedSecret> {
    let request = PromptRequest::Secret {
        title: title.to_owned(),
        message,
        allow_save: true,
        save_default,
    };
    match env.prompts.ask(env.context, request).await? {
        PromptResponse::Secret { value, save } => Ok(ObtainedSecret {
            value,
            save,
            from_store: false,
        }),
        _ => Err(AppError::cancelled()),
    }
}

/// キーチェーンから読む。読めなくても接続は続けるため、失敗はログに残して `None` を返す。
///
/// 引数: `key` は対象の秘密情報。
/// 戻り値: 保存されていた値。
async fn read_stored_secret(key: &SecretKey) -> Option<String> {
    match secrets::get_async(key.clone()).await {
        Ok(value) => value,
        Err(err) => {
            tracing::warn!("キーチェーンを読めません: {err}");
            None
        }
    }
}

/// キーチェーンに保存する。保存できなくても接続は続けるため、失敗はログに残す。
///
/// 引数: `key` は対象、`value` は保存する値。
async fn store_secret(key: SecretKey, value: String) {
    if let Err(err) = secrets::set_async(key, value).await {
        tracing::warn!("キーチェーンに保存できません: {err}");
    }
}

/// 使えなかった保存済みの値をキーチェーンから消す。
///
/// 引数: `key` は対象の秘密情報。
async fn forget_secret(key: SecretKey) {
    if let Err(err) = secrets::delete_async(key).await {
        tracing::warn!("キーチェーンから削除できません: {err}");
    }
}

/// サーバが受け付ける認証方式を表示用の文字列にする。
///
/// 引数: `methods` は認証方式の集合。
/// 戻り値: カンマ区切りの方式名。
fn describe_methods(methods: &MethodSet) -> String {
    let names: Vec<&str> = methods.iter().map(<&str>::from).collect();
    if names.is_empty() {
        "なし".to_owned()
    } else {
        names.join(", ")
    }
}
