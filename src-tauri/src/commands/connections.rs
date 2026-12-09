use std::collections::HashSet;
use std::time::Instant;

use serde::Serialize;
use tauri::State;

use crate::config::model::ConnectionProfile;
use crate::config::settings::{Settings, ensure_skin_selectable};
use crate::config::store::ConnectionPlacement;
use crate::db::elapsed_ms;
use crate::error::{AppError, AppResult};
use crate::secrets;
use crate::session::{self, db_password_key};
use crate::state::AppState;
use crate::window::WindowMaterial;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub version: String,
    pub startup_warnings: Vec<String>,
    pub platform: &'static str,
    pub window_material: WindowMaterial,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretStatus {
    pub db_password_saved: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestResult {
    pub server_version: String,
    pub elapsed_ms: u64,
}

/// アプリのバージョン、起動時の警告、OS の種類、ウィンドウの背景にかけた効果を返す。
///
/// 引数: `app` はアプリハンドル、`state` はアプリの状態。
/// 戻り値: アプリの情報。
#[tauri::command]
pub fn app_info(app: tauri::AppHandle, state: State<'_, AppState>) -> AppInfo {
    AppInfo {
        version: app.package_info().version.to_string(),
        startup_warnings: state.startup_warnings.clone(),
        platform: std::env::consts::OS,
        window_material: state.window_material,
    }
}

/// 保存済みの接続定義を返す。
///
/// 引数: `state` はアプリの状態。
/// 戻り値: 接続定義の一覧。
#[tauri::command]
pub fn connections_list(state: State<'_, AppState>) -> Vec<ConnectionProfile> {
    state.connections.list()
}

/// 接続定義を保存し、パスワードの保存設定に合わせてキーチェーンを更新する。
/// 新しいパスワードは定義の保存前にキーチェーンへ書き、定義の保存に失敗したら、以前は保存していなかった場合に限って消す。
/// 保存をやめる場合のキーチェーンの削除は、定義を保存した後に行う（残っても、定義が「保存しない」なので使われない）。
///
/// 付けるプロファイルが設定にない場合は保存しない。
///
/// 引数: `state` はアプリの状態、`profile` は接続定義、`password` は新しく入力されたパスワード（変更なしなら `None`）。
/// 戻り値: 保存した接続定義。
#[tauri::command]
pub async fn connection_save(
    state: State<'_, AppState>,
    mut profile: ConnectionProfile,
    password: Option<String>,
) -> AppResult<ConnectionProfile> {
    profile.validate()?;
    if let Some(id) = &profile.access_profile_id
        && state.settings.get().profile(id).is_none()
    {
        return Err(AppError::invalid(
            "選んだプロファイルが見つかりません。設定のプロファイルを確かめてください",
        ));
    }
    if profile.id.trim().is_empty() {
        profile.id = uuid::Uuid::new_v4().to_string();
    }
    let previously_stored = state
        .connections
        .get(&profile.id)
        .is_ok_and(|existing| existing.save_password && existing.driver.is_mysql_family());
    let key = db_password_key(&profile);
    let store_password = profile.save_password && profile.driver.is_mysql_family();
    let mut wrote_password = false;
    if store_password && let Some(password) = password {
        secrets::check_storable(&password)?;
        secrets::set_async(key.clone(), password).await?;
        wrote_password = true;
    }
    let saved = match state.connections.upsert(profile) {
        Ok(saved) => saved,
        Err(err) => {
            if wrote_password
                && !previously_stored
                && let Err(cleanup) = secrets::delete_async(key).await
            {
                tracing::warn!("保存に失敗した接続のパスワードを消せません: {cleanup}");
            }
            return Err(err);
        }
    };
    if !store_password && let Err(err) = secrets::delete_async(key).await {
        tracing::warn!("保存しない設定にした接続のパスワードを消せません: {err}");
    }
    Ok(saved)
}

/// 接続定義を削除し、保存済みのパスワード・履歴・保存クエリ・行を特定する列も消す。後始末を先に行い、
/// 失敗したら定義を残してエラーを返す（もう一度削除できるようにする）。
///
/// 引数: `state` はアプリの状態、`id` は接続定義の ID。
/// 戻り値: 成功時は `()`。
#[tauri::command]
pub async fn connection_delete(state: State<'_, AppState>, id: String) -> AppResult<()> {
    let profile = state.connections.get(&id)?;
    secrets::delete_async(db_password_key(&profile)).await?;
    let history = state.history.clone();
    let history_id = id.clone();
    tokio::task::spawn_blocking(move || history.forget_connection(&history_id)).await??;
    state.row_keys.forget_connection(&id)?;
    state.connections.delete(&id)
}

/// 接続定義を複製する。パスワードは複製しない。
///
/// 引数: `state` はアプリの状態、`id` は複製元の ID。
/// 戻り値: 新しい接続定義。
#[tauri::command]
pub fn connection_duplicate(
    state: State<'_, AppState>,
    id: String,
) -> AppResult<ConnectionProfile> {
    let mut copy = state.connections.get(&id)?;
    copy.id = String::new();
    copy.name = format!("{} のコピー", copy.name);
    state.connections.upsert(copy)
}

/// 接続定義の並び順とグループを変えて、まとめて保存する。
///
/// 引数: `state` はアプリの状態、`placements` は新しい順の接続定義の ID とグループ（全件）。
/// 戻り値: 成功時は `()`。
#[tauri::command]
pub fn connections_arrange(
    state: State<'_, AppState>,
    placements: Vec<ConnectionPlacement>,
) -> AppResult<()> {
    state.connections.arrange(&placements)
}

/// 入力中の接続定義で実際に接続し、すぐに閉じる。
///
/// 引数: `state` はアプリの状態、`profile` は接続定義（未保存でもよい）、`password` は入力中のパスワード。
/// 戻り値: サーバのバージョンと所要時間。
#[tauri::command]
pub async fn connection_test(
    state: State<'_, AppState>,
    profile: ConnectionProfile,
    password: Option<String>,
) -> AppResult<TestResult> {
    let started = Instant::now();
    let session = session::open(&profile, password, &state.open_deps()).await?;
    let server_version = session.db.server_version();
    session.close().await;
    Ok(TestResult {
        server_version,
        elapsed_ms: elapsed_ms(started),
    })
}

/// DB のパスワードがキーチェーンに保存されているかを返す。値そのものは返さない。
///
/// 引数: `state` はアプリの状態、`connection_id` は接続定義の ID。
/// 戻り値: 保存の有無。
#[tauri::command]
pub async fn secret_status(
    state: State<'_, AppState>,
    connection_id: String,
) -> AppResult<SecretStatus> {
    let profile = state.connections.get(&connection_id)?;
    let saved = secrets::get_async(db_password_key(&profile))
        .await?
        .is_some();
    Ok(SecretStatus {
        db_password_saved: saved,
    })
}

/// キーチェーンから DB のパスワードを消す。
///
/// 引数: `state` はアプリの状態、`connection_id` は接続定義の ID。
/// 戻り値: 成功時は `()`。
#[tauri::command]
pub async fn secret_clear(state: State<'_, AppState>, connection_id: String) -> AppResult<()> {
    let profile = state.connections.get(&connection_id)?;
    secrets::delete_async(db_password_key(&profile)).await
}

/// 現在の設定を返す。
///
/// 引数: `state` はアプリの状態。
/// 戻り値: 設定。
#[tauri::command]
pub fn settings_get(state: State<'_, AppState>) -> Settings {
    state.settings.get()
}

/// 設定を保存する。見た目が組み込みにない（今の設定から変えていない場合を除く）場合と、
/// 接続が使っているプロファイルを消そうとしている場合は保存しない。
///
/// 引数: `state` はアプリの状態、`settings` は新しい設定。
/// 戻り値: 保存した設定。
#[tauri::command]
pub fn settings_save(state: State<'_, AppState>, settings: Settings) -> AppResult<Settings> {
    let current = state.settings.get();
    ensure_skin_selectable(&settings.skin, &current.skin)?;
    let kept: HashSet<&str> = settings
        .profiles
        .iter()
        .map(|profile| profile.id.as_str())
        .collect();
    let removed: HashSet<String> = current
        .profiles
        .into_iter()
        .map(|profile| profile.id)
        .filter(|id| !kept.contains(id.as_str()))
        .collect();
    let users: Vec<String> = state
        .connections
        .list()
        .into_iter()
        .filter(|connection| {
            connection
                .access_profile_id
                .as_ref()
                .is_some_and(|id| removed.contains(id))
        })
        .map(|connection| connection.name)
        .collect();
    if !users.is_empty() {
        return Err(AppError::invalid(format!(
            "接続「{}」が使っているプロファイルは消せません",
            users.join("」「")
        )));
    }
    state.settings.save(settings)
}
