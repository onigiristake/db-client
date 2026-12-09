use tauri::State;

use crate::error::AppResult;
use crate::prompt::PromptResponse;
use crate::session::{self, SessionInfo};
use crate::state::AppState;

/// 保存済みの接続定義で接続し、セッションを登録する。
///
/// 引数: `state` はアプリの状態、`connection_id` は接続定義の ID。
/// 戻り値: セッションの情報。
#[tauri::command]
pub async fn session_open(
    state: State<'_, AppState>,
    connection_id: String,
) -> AppResult<SessionInfo> {
    let profile = state.connections.get(&connection_id)?;
    let session = session::open(&profile, None, &state.open_deps()).await?;
    let current_database = match session.db.current_database().await {
        Ok(database) => database,
        Err(err) => {
            tracing::warn!("現在の DB を取得できません: {err}");
            None
        }
    };
    let session = state
        .sessions
        .insert(session, state.on_session_lost.clone())
        .await;
    Ok(SessionInfo {
        session_id: session.id.clone(),
        connection_id: session.connection_id.clone(),
        dialect: session.db.dialect(),
        server_version: session.db.server_version(),
        current_database,
    })
}

/// セッションを閉じる。
///
/// 引数: `state` はアプリの状態、`session_id` はセッション ID。
#[tauri::command]
pub async fn session_close(state: State<'_, AppState>, session_id: String) -> AppResult<()> {
    state.sessions.close(&session_id).await;
    Ok(())
}

/// テーブルデータの編集の禁止を、このセッションの間だけ解除する・戻す。接続を閉じるか再接続すると元に戻る。
/// SQL での書き込みとスキーマの変更の禁止（DB の読み取り専用モードを含む）は変えない。
///
/// 引数: `state` はアプリの状態、`session_id` はセッション ID、`unlocked` は解除するか。
/// 戻り値: 成功時は `()`。セッションが閉じていれば `NotFound`。
#[tauri::command]
pub async fn session_set_data_edit_unlocked(
    state: State<'_, AppState>,
    session_id: String,
    unlocked: bool,
) -> AppResult<()> {
    let session = state.sessions.get(&session_id).await?;
    session.set_data_edit_unlocked(unlocked);
    tracing::info!(
        "接続 {} のテーブルデータの編集の一時的な解除: {unlocked}",
        session.connection_id
    );
    Ok(())
}

/// 確認ダイアログの応答を受け取り、待っている処理へ渡す。
///
/// 引数: `state` はアプリの状態、`id` は確認要求の ID、`response` は応答。
/// 戻り値: 成功時は `()`。
#[tauri::command]
pub fn prompt_respond(
    state: State<'_, AppState>,
    id: String,
    response: PromptResponse,
) -> AppResult<()> {
    state.prompts.respond(&id, response)
}
