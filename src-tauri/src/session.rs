use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;

use serde::Serialize;
use tokio::sync::RwLock;

use crate::config::model::{ConnectionProfile, Driver};
use crate::db::DbConnection;
use crate::db::ident::Dialect;
use crate::db::mysql::{MysqlConnectParams, MysqlDb};
use crate::db::sqlite::SqliteDb;
use crate::error::{AppError, AppResult};
use crate::prompt::{PromptHub, PromptRequest, PromptResponse};
use crate::secrets::{self, SecretKey};
use crate::ssh::config::SshConfig;
use crate::ssh::route::{DEFAULT_CONNECT_TIMEOUT_SECS, TokenEnv, build_route};
use crate::ssh::tunnel::{SshTunnel, TunnelDeps};

const MONITOR_INTERVAL: Duration = Duration::from_secs(30);
const PING_TIMEOUT: Duration = Duration::from_secs(10);

pub type LostCallback = Arc<dyn Fn(&str) + Send + Sync>;

pub struct OpenDeps {
    pub prompts: Arc<PromptHub>,
    pub home: PathBuf,
    pub local_user: String,
    pub app_known_hosts: PathBuf,
}

pub struct Session {
    pub id: String,
    pub connection_id: String,
    pub db: DbConnection,
    tunnel: Option<SshTunnel>,
    data_edit_unlocked: AtomicBool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    pub session_id: String,
    pub connection_id: String,
    pub dialect: Dialect,
    pub server_version: String,
    pub current_database: Option<String>,
}

impl Session {
    /// SSH トンネルと DB 接続が使えるかを確かめる。
    ///
    /// 戻り値: 使えれば `true`。
    async fn is_alive(&self) -> bool {
        if let Some(tunnel) = &self.tunnel
            && !tunnel.is_alive()
        {
            return false;
        }
        matches!(
            tokio::time::timeout(PING_TIMEOUT, self.db.ping()).await,
            Ok(Ok(()))
        )
    }

    /// テーブルデータの編集の禁止を、このセッションの間だけ解除しているかを返す。
    ///
    /// 戻り値: 解除していれば `true`。
    pub fn data_edit_unlocked(&self) -> bool {
        self.data_edit_unlocked.load(Ordering::SeqCst)
    }

    /// テーブルデータの編集の禁止を、このセッションの間だけ解除する・戻す。
    /// 状態はセッションにだけ持つので、接続を閉じるか再接続すると（新しいセッションになり）元に戻る。
    ///
    /// 引数: `unlocked` は解除するか。
    pub fn set_data_edit_unlocked(&self, unlocked: bool) {
        self.data_edit_unlocked.store(unlocked, Ordering::SeqCst);
    }

    /// DB 接続を閉じ、SSH トンネルを切断する。
    pub async fn close(self) {
        self.db.close().await;
        if let Some(tunnel) = self.tunnel {
            tunnel.close().await;
        }
    }
}

#[derive(Default)]
pub struct SessionManager {
    sessions: RwLock<HashMap<String, Arc<Session>>>,
}

impl SessionManager {
    /// セッションを登録し、切断の見張りを始める。
    ///
    /// 引数: `session` は開いたセッション、`on_lost` は切断を見つけたときの通知先。
    /// 戻り値: 登録したセッション。
    pub async fn insert(&self, session: Session, on_lost: LostCallback) -> Arc<Session> {
        let session = Arc::new(session);
        self.sessions
            .write()
            .await
            .insert(session.id.clone(), session.clone());
        spawn_monitor(Arc::downgrade(&session), on_lost);
        session
    }

    /// セッションを返す。
    ///
    /// 引数: `id` はセッション ID。
    /// 戻り値: セッション。閉じていれば `NotFound`。
    pub async fn get(&self, id: &str) -> AppResult<Arc<Session>> {
        self.sessions
            .read()
            .await
            .get(id)
            .cloned()
            .ok_or_else(|| AppError::not_found("接続は閉じています。もう一度接続してください"))
    }

    /// セッションを登録から外して閉じる。実行中の処理が参照していれば、終わったときに解放される。
    ///
    /// 引数: `id` はセッション ID。
    pub async fn close(&self, id: &str) {
        let removed = self.sessions.write().await.remove(id);
        if let Some(session) = removed
            && let Ok(session) = Arc::try_unwrap(session)
        {
            session.close().await;
        }
    }
}

/// 一定間隔で接続を確かめ、切れていたら通知する。セッションが閉じられたら終わる。
///
/// 引数: `session` はセッションへの弱い参照、`on_lost` は通知先。
fn spawn_monitor(session: Weak<Session>, on_lost: LostCallback) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(MONITOR_INTERVAL);
        interval.tick().await;
        loop {
            interval.tick().await;
            let Some(session) = session.upgrade() else {
                return;
            };
            if !session.is_alive().await {
                on_lost(&session.id);
                return;
            }
        }
    });
}

/// 接続定義に従って DB に接続する。SSH のホップがあれば先にトンネルを張る。
///
/// 引数: `profile` は接続定義、`password_override` は編集画面で入力中のパスワード、`deps` は確認ダイアログなど。
/// 戻り値: 開いたセッション。
pub async fn open(
    profile: &ConnectionProfile,
    password_override: Option<String>,
    deps: &OpenDeps,
) -> AppResult<Session> {
    profile.validate()?;
    let (db, tunnel) = match profile.driver {
        Driver::Sqlite => {
            let path = profile.sqlite_path.clone().unwrap_or_default();
            (DbConnection::Sqlite(SqliteDb::open(path).await?), None)
        }
        Driver::Mysql | Driver::Mariadb => connect_mysql(profile, password_override, deps).await?,
    };
    Ok(Session {
        id: uuid::Uuid::new_v4().to_string(),
        connection_id: profile.id.clone(),
        db,
        tunnel,
        data_edit_unlocked: AtomicBool::new(false),
    })
}

/// MySQL/MariaDB に接続する。SSH を使う場合は、トンネルのローカルポートへ接続する。
/// `~/.ssh/config` を読んだときの警告（未対応の Match を読み飛ばしたことなど）は、ログに残す。
///
/// 引数: `profile` は接続定義、`password_override` は入力中のパスワード、`deps` は確認ダイアログなど。
/// 戻り値: DB 接続とトンネル。
async fn connect_mysql(
    profile: &ConnectionProfile,
    password_override: Option<String>,
    deps: &OpenDeps,
) -> AppResult<(DbConnection, Option<SshTunnel>)> {
    let (password, save) = resolve_db_password(profile, password_override, &deps.prompts).await?;
    let tunnel = if profile.ssh_hops.is_empty() {
        None
    } else {
        let home = deps.home.clone();
        let config = tokio::task::spawn_blocking(move || SshConfig::load(&home)).await??;
        let env = TokenEnv {
            home: deps.home.clone(),
            local_user: deps.local_user.clone(),
        };
        let route = build_route(&profile.ssh_hops, &config, &env)?;
        for warning in config.warnings().iter().chain(&route.warnings) {
            tracing::warn!("SSH の経路: {warning}");
        }
        let tunnel_deps = TunnelDeps {
            prompts: deps.prompts.clone(),
            context: profile.name.clone(),
            home: deps.home.clone(),
            app_known_hosts: deps.app_known_hosts.clone(),
        };
        Some(SshTunnel::open(&route.hops, profile.host.trim(), profile.port, &tunnel_deps).await?)
    };
    let (host, port, tls_hostname) = match &tunnel {
        Some(tunnel) => (
            "127.0.0.1".to_owned(),
            tunnel.local_port(),
            Some(profile.host.trim().to_owned()),
        ),
        None => (profile.host.trim().to_owned(), profile.port, None),
    };
    let params = MysqlConnectParams {
        host,
        port,
        user: profile.username.clone(),
        password: password.clone(),
        database: profile.database.clone(),
        ssl_mode: profile.ssl_mode,
        tls_hostname,
        connect_timeout: Duration::from_secs(DEFAULT_CONNECT_TIMEOUT_SECS),
    };
    match MysqlDb::connect(params).await {
        Ok(db) => {
            if save && let Err(err) = secrets::set_async(db_password_key(profile), password).await {
                tracing::warn!("DB のパスワードをキーチェーンに保存できません: {err}");
            }
            Ok((DbConnection::Mysql(db), tunnel))
        }
        Err(err) => {
            if let Some(tunnel) = tunnel {
                tunnel.close().await;
            }
            Err(err)
        }
    }
}

/// DB のパスワードのキーチェーン上の名前を返す。
///
/// 引数: `profile` は接続定義。
/// 戻り値: 秘密情報のキー。
pub fn db_password_key(profile: &ConnectionProfile) -> SecretKey {
    SecretKey::DbPassword {
        connection_id: profile.id.clone(),
    }
}

/// DB のパスワードを決める。入力中の値 → キーチェーン → 利用者への問い合わせ、の順に使う。
///
/// 引数: `profile` は接続定義、`password_override` は入力中のパスワード、`prompts` は確認ダイアログ。
/// 戻り値: パスワードと、接続後にキーチェーンへ保存するかどうか。
async fn resolve_db_password(
    profile: &ConnectionProfile,
    password_override: Option<String>,
    prompts: &PromptHub,
) -> AppResult<(String, bool)> {
    if let Some(password) = password_override {
        return Ok((password, false));
    }
    if profile.save_password && !profile.id.is_empty() {
        match secrets::get_async(db_password_key(profile)).await {
            Ok(Some(password)) => return Ok((password, false)),
            Ok(None) => {}
            Err(err) => tracing::warn!("キーチェーンを読めません: {err}"),
        }
    }
    let can_save = profile.save_password && !profile.id.is_empty();
    let request = PromptRequest::Secret {
        title: "DB のパスワード".to_owned(),
        message: format!(
            "{}@{} のパスワードを入力してください",
            profile.username, profile.host
        ),
        allow_save: can_save,
        save_default: can_save,
    };
    match prompts.ask(&profile.name, request).await? {
        PromptResponse::Secret { value, save } => Ok((value, save && can_save)),
        _ => Err(AppError::cancelled()),
    }
}
