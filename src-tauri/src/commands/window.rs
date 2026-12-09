use tauri::{AppHandle, State, WebviewWindow};

use crate::error::AppResult;
use crate::window::{self, ModalRequest, ModalState, WindowModeState};

/// 開いている接続の有無に合わせて、ウィンドウを接続一覧だけの小さい大きさと接続画面の大きさで切り替える。
/// 同期のコマンドなのでメインスレッドで動き、大きさ・位置などの変更をまとめて 1 回で反映する。
/// 接続画面の大きさに戻したときは、このコマンドの完了後に `window_apply_workspace_min_size` を呼ぶ。
///
/// 引数: `window` は呼び出したウィンドウ、`state` は小さくする前の状態を覚える場所、`compact` は小さくするか。
/// 戻り値: なし。ウィンドウの操作に失敗したらエラー。
#[tauri::command]
pub fn window_set_compact(
    window: WebviewWindow,
    state: State<'_, WindowModeState>,
    compact: bool,
) -> AppResult<()> {
    window::set_compact(&window, &state, compact)
}

/// 接続画面の最小サイズを付ける。`window_set_compact` で接続画面の大きさに戻したあとで呼ぶ
/// （先に付けると、最小サイズまで広がる途中が見えるため）。
///
/// 引数: `window` は呼び出したウィンドウ。
/// 戻り値: なし。ウィンドウの操作に失敗したらエラー。
#[tauri::command]
pub fn window_apply_workspace_min_size(window: WebviewWindow) -> AppResult<()> {
    window::apply_workspace_min_size(&window)
}

/// メインの上に重ねて別ウィンドウ（設定・接続の編集）を開く。すでに開いていれば前に出す。
/// Windows では同期のコマンドでウィンドウを作ると止まることがあるため、async のコマンドにする。
///
/// 引数: `app` はアプリハンドル、`state` は別ウィンドウの状態、`request` は開く内容。
/// 戻り値: なし。ウィンドウを作れなかったらエラー。
#[tauri::command]
pub async fn window_open_modal(
    app: AppHandle,
    state: State<'_, ModalState>,
    request: ModalRequest,
) -> AppResult<()> {
    window::open_modal(&app, &state, request)
}

/// 開いている別ウィンドウの内容を返す。別ウィンドウが起動時に呼ぶ。
///
/// 引数: `state` は別ウィンドウの状態。
/// 戻り値: 開く内容。開いていない（閉じ始めた）なら `None`。
#[tauri::command]
pub fn window_modal_request(state: State<'_, ModalState>) -> Option<ModalRequest> {
    state.request()
}

/// 別ウィンドウを閉じる。別ウィンドウが保存して閉じるときに呼び、`notice` をメインに出してもらう。
///
/// 引数: `app` はアプリハンドル、`state` は別ウィンドウの状態、`notice` はメインに出す知らせ（なければ `None`）。
/// 戻り値: なし。閉じられなかったらエラー。
#[tauri::command]
pub fn window_close_modal(
    app: AppHandle,
    state: State<'_, ModalState>,
    notice: Option<String>,
) -> AppResult<()> {
    window::close_modal(&app, &state, notice)
}
