use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tracing_appender::non_blocking::WorkerGuard;
use tracing_appender::rolling::{RollingFileAppender, Rotation};

use crate::config::row_keys::RowKeyStore;
use crate::config::settings::SettingsStore;
use crate::config::store::ConnectionStore;
use crate::db::dump::DumpRegistry;
use crate::error::{AppError, AppResult, ErrorKind};
use crate::history::HistoryStore;
use crate::prompt::{PROMPT_EVENT, PromptHub};
use crate::session::{LostCallback, OpenDeps, SessionManager};
use crate::window::WindowMaterial;

pub const SESSION_LOST_EVENT: &str = "session-lost";
const LOG_FILE_PREFIX: &str = "db-client.log";
const MAX_LOG_FILES: usize = 14;

static LOG_GUARD: OnceLock<WorkerGuard> = OnceLock::new();

pub struct AppState {
    pub connections: ConnectionStore,
    pub settings: Arc<SettingsStore>,
    pub row_keys: RowKeyStore,
    pub history: Arc<HistoryStore>,
    pub sessions: SessionManager,
    pub prompts: Arc<PromptHub>,
    pub home: PathBuf,
    pub local_user: String,
    pub app_known_hosts: PathBuf,
    pub on_session_lost: LostCallback,
    pub startup_warnings: Vec<String>,
    pub window_material: WindowMaterial,
    pub dumps: DumpRegistry,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionLostPayload {
    session_id: String,
}

impl AppState {
    /// 保存先のディレクトリを決め、各ストアを読み込んでアプリの状態を作る。
    ///
    /// 引数: `app` は Tauri のアプリハンドル。
    /// 戻り値: アプリの状態。
    pub fn build(app: &AppHandle) -> AppResult<Self> {
        let paths = app.path();
        let config_dir = paths.app_config_dir()?;
        let data_dir = paths.app_data_dir()?;
        let home = paths.home_dir()?;

        let mut startup_warnings = Vec::new();
        if let Err(reason) = init_logging(&paths.app_log_dir()?) {
            startup_warnings.push(format!(
                "ログファイルを作れないため、ログを記録しません: {reason}"
            ));
        }
        let connections = load_store(
            &config_dir.join("connections.json"),
            ConnectionStore::load,
            ConnectionStore::read_only,
            &mut startup_warnings,
        )?;
        let settings = Arc::new(load_store(
            &config_dir.join("settings.json"),
            SettingsStore::load,
            SettingsStore::read_only,
            &mut startup_warnings,
        )?);
        let row_keys = load_store(
            &config_dir.join("row_keys.json"),
            RowKeyStore::load,
            RowKeyStore::read_only,
            &mut startup_warnings,
        )?;
        let history = Arc::new(open_history(
            &data_dir.join("history.sqlite3"),
            &mut startup_warnings,
        )?);

        let prompt_handle = app.clone();
        let prompts = Arc::new(PromptHub::new(move |event| {
            prompt_handle
                .emit(PROMPT_EVENT, event)
                .map_err(AppError::from)
        }));
        let lost_handle = app.clone();
        let on_session_lost: LostCallback = Arc::new(move |session_id: &str| {
            let payload = SessionLostPayload {
                session_id: session_id.to_owned(),
            };
            if let Err(err) = lost_handle.emit(SESSION_LOST_EVENT, payload) {
                tracing::warn!("切断の通知を送れません: {err}");
            }
        });

        Ok(Self {
            connections,
            settings,
            row_keys,
            history,
            sessions: SessionManager::default(),
            prompts,
            home,
            local_user: local_user(),
            app_known_hosts: data_dir.join("known_hosts"),
            on_session_lost,
            startup_warnings,
            window_material: WindowMaterial::None,
            dumps: DumpRegistry::default(),
        })
    }

    /// 接続を開くときに使う依存を返す。
    ///
    /// 戻り値: 確認ダイアログ・ホームディレクトリなど。
    pub fn open_deps(&self) -> OpenDeps {
        OpenDeps {
            prompts: self.prompts.clone(),
            home: self.home.clone(),
            local_user: self.local_user.clone(),
            app_known_hosts: self.app_known_hosts.clone(),
        }
    }
}

/// 設定ファイルを読み込む。形式が壊れていれば退避して新しく始める。新しい版のファイルや一時的な読み込みエラーなど
/// それ以外の理由で読めなければ、ファイルには触れずに保存できない状態で起動する。どちらも起動時の警告に残す。
///
/// 引数: `path` はファイル、`load` は読み込み関数、`read_only` は保存できないストアを作る関数、`warnings` は警告の出力先。
/// 戻り値: 読み込んだストア。
fn load_store<T>(
    path: &Path,
    load: impl Fn(PathBuf) -> AppResult<T>,
    read_only: impl Fn(PathBuf, String) -> T,
    warnings: &mut Vec<String>,
) -> AppResult<T> {
    match load(path.to_path_buf()) {
        Ok(store) => Ok(store),
        Err(err) if err.kind != ErrorKind::Corrupt => {
            tracing::error!("設定ファイルを読み込めません: {err}");
            warnings.push(format!(
                "{} を読み込めないため、変更を保存しない状態で起動しました（{}）",
                path.display(),
                err.message
            ));
            Ok(read_only(path.to_path_buf(), err.message))
        }
        Err(err) => {
            let backup = backup_path(path);
            if let Err(rename_err) = std::fs::rename(path, &backup) {
                tracing::error!("壊れた設定ファイルを退避できません: {rename_err}");
                warnings.push(format!(
                    "{} の形式が壊れており、退避もできないため、変更を保存しない状態で起動しました（{}）",
                    path.display(),
                    err.message
                ));
                return Ok(read_only(path.to_path_buf(), err.message));
            }
            tracing::error!("設定ファイルを読み込めないため退避しました: {err}");
            warnings.push(format!(
                "{} を読み込めないため {} に退避し、新しく始めました（{}）",
                path.display(),
                backup.display(),
                err.message
            ));
            load(path.to_path_buf())
        }
    }
}

/// 壊れたファイルの退避先を返す。同じフォルダに、時刻を付けた名前で置く。
///
/// 引数: `path` は元のファイル。
/// 戻り値: 退避先のパス。
fn backup_path(path: &Path) -> PathBuf {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    path.with_file_name(format!("{name}.broken-{stamp}"))
}

/// 履歴を開く。開けなければファイルを退避して作り直し、それも失敗したらメモリ上の履歴で起動する（履歴がなくても使えるようにするため）。
/// どちらの場合も起動時の警告に残す。
///
/// 引数: `path` は履歴ファイル、`warnings` は警告の出力先。
/// 戻り値: 履歴ストア。
fn open_history(path: &Path, warnings: &mut Vec<String>) -> AppResult<HistoryStore> {
    let err = match HistoryStore::open(path) {
        Ok(store) => return Ok(store),
        Err(err) => err,
    };
    tracing::error!("履歴ファイルを開けません: {err}");
    if path.exists() {
        let backup = backup_path(path);
        match std::fs::rename(path, &backup) {
            Ok(()) => match HistoryStore::open(path) {
                Ok(store) => {
                    warnings.push(format!(
                        "履歴ファイルを開けないため {} に退避し、新しく始めました（{}）",
                        backup.display(),
                        err.message
                    ));
                    return Ok(store);
                }
                Err(reopen_err) => tracing::error!("履歴ファイルを作り直せません: {reopen_err}"),
            },
            Err(rename_err) => tracing::error!("履歴ファイルを退避できません: {rename_err}"),
        }
    }
    warnings.push(format!(
        "履歴ファイルを開けないため、今回は履歴を保存しません（{}）",
        err.message
    ));
    HistoryStore::open_in_memory()
}

/// ログをアプリのログディレクトリへ日ごとに出力し、古いファイルは一定数を超えたら消す。パスワードや SQL 本文は出力しない方針。
///
/// 引数: `log_dir` はログディレクトリ。
/// 戻り値: 成功時は `()`。ログファイルを作れなければその理由。
fn init_logging(log_dir: &Path) -> Result<(), String> {
    if LOG_GUARD.get().is_some() {
        return Ok(());
    }
    let appender = RollingFileAppender::builder()
        .rotation(Rotation::DAILY)
        .filename_prefix(LOG_FILE_PREFIX)
        .max_log_files(MAX_LOG_FILES)
        .build(log_dir)
        .map_err(|err| err.to_string())?;
    let (writer, guard) = tracing_appender::non_blocking(appender);
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info,russh=warn,mysql_async=warn"));
    tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(writer)
        .with_ansi(false)
        .try_init()
        .map_err(|err| err.to_string())?;
    LOG_GUARD
        .set(guard)
        .map_err(|_| "ログの初期化が重複しました".to_owned())
}

/// ローカルのユーザー名を返す。ssh config の `%u` と既定のリモートユーザーに使う。
///
/// 戻り値: ユーザー名（取れなければ空）。
fn local_user() -> String {
    std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .unwrap_or_default()
}
