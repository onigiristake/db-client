use tauri::State;

use crate::error::AppResult;
use crate::history::{HistoryEntry, SavedQuery};
use crate::state::AppState;

/// 履歴を新しい順に返す。
///
/// 引数: `state` はアプリの状態、`connection_id` は接続定義の ID、`search` は検索文字列、`limit` は件数の上限。
/// 戻り値: 履歴の一覧。
#[tauri::command]
pub async fn history_list(
    state: State<'_, AppState>,
    connection_id: String,
    search: Option<String>,
    limit: u32,
) -> AppResult<Vec<HistoryEntry>> {
    let history = state.history.clone();
    tokio::task::spawn_blocking(move || history.list(&connection_id, search.as_deref(), limit))
        .await?
}

/// 履歴を消す。接続を指定しなければすべて消す。
///
/// 引数: `state` はアプリの状態、`connection_id` は対象の接続定義の ID。
/// 戻り値: 消した件数。
#[tauri::command]
pub async fn history_clear(
    state: State<'_, AppState>,
    connection_id: Option<String>,
) -> AppResult<u64> {
    let history = state.history.clone();
    tokio::task::spawn_blocking(move || history.clear(connection_id.as_deref())).await?
}

/// 保存クエリの一覧を返す。
///
/// 引数: `state` はアプリの状態、`connection_id` は接続定義の ID。
/// 戻り値: 保存クエリの一覧。
#[tauri::command]
pub async fn saved_query_list(
    state: State<'_, AppState>,
    connection_id: String,
) -> AppResult<Vec<SavedQuery>> {
    let history = state.history.clone();
    tokio::task::spawn_blocking(move || history.saved_list(&connection_id)).await?
}

/// 保存クエリを追加または更新する。
///
/// 引数: `state` はアプリの状態、`query` は保存するクエリ。
/// 戻り値: 保存したクエリ。
#[tauri::command]
pub async fn saved_query_save(
    state: State<'_, AppState>,
    query: SavedQuery,
) -> AppResult<SavedQuery> {
    let history = state.history.clone();
    tokio::task::spawn_blocking(move || history.saved_upsert(query)).await?
}

/// 保存クエリを消す。
///
/// 引数: `state` はアプリの状態、`id` は保存クエリの ID。
/// 戻り値: 成功時は `()`。
#[tauri::command]
pub async fn saved_query_delete(state: State<'_, AppState>, id: String) -> AppResult<()> {
    let history = state.history.clone();
    tokio::task::spawn_blocking(move || history.saved_delete(&id)).await?
}
