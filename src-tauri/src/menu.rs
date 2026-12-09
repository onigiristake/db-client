use tauri::menu::{
    AboutMetadata, Menu, MenuBuilder, MenuEvent, MenuItemBuilder, SubmenuBuilder, WINDOW_SUBMENU_ID,
};
use tauri::{AppHandle, Emitter, Manager};

use crate::window::{MAIN_WINDOW_LABEL, MODAL_WINDOW_LABEL};

pub const MENU_COMMAND_EVENT: &str = "menu-command";
const NEW_QUERY_ID: &str = "new-query";
const CLOSE_TAB_ID: &str = "close-tab";
const CLOSE_WINDOW_ID: &str = "close-window";
const NEW_QUERY_COMMAND: &str = "newQuery";
const CLOSE_TAB_COMMAND: &str = "closeTab";

/// macOS のメニューを作る。Tauri の既定メニューと同じ構成を日本語にし、「ファイル」に「新しいクエリ」
/// 「タブを閉じる」「ウィンドウを閉じる」を置く。この3つにはキーを割り当てない（ショートカットは設定で変えられ、
/// 画面側で受け取るため。メニューにキーがあると、画面より先にメニューが受け取ってしまう）。
///
/// 引数: `app` はアプリハンドル。
/// 戻り値: メニュー。
pub fn build_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let package = app.package_info();
    let about = AboutMetadata {
        name: Some(package.name.clone()),
        version: Some(package.version.to_string()),
        ..Default::default()
    };
    let app_menu = SubmenuBuilder::new(app, &package.name)
        .about_with_text(format!("{} について", package.name), Some(about))
        .separator()
        .services_with_text("サービス")
        .separator()
        .hide_with_text(format!("{} を隠す", package.name))
        .hide_others_with_text("ほかを隠す")
        .show_all_with_text("すべてを表示")
        .separator()
        .quit_with_text(format!("{} を終了", package.name))
        .build()?;
    let file_menu = SubmenuBuilder::new(app, "ファイル")
        .item(&MenuItemBuilder::with_id(NEW_QUERY_ID, "新しいクエリ").build(app)?)
        .item(&MenuItemBuilder::with_id(CLOSE_TAB_ID, "タブを閉じる").build(app)?)
        .separator()
        .item(&MenuItemBuilder::with_id(CLOSE_WINDOW_ID, "ウィンドウを閉じる").build(app)?)
        .build()?;
    let edit_menu = SubmenuBuilder::new(app, "編集")
        .undo_with_text("取り消す")
        .redo_with_text("やり直す")
        .separator()
        .cut_with_text("カット")
        .copy_with_text("コピー")
        .paste_with_text("ペースト")
        .select_all_with_text("すべてを選択")
        .build()?;
    let view_menu = SubmenuBuilder::new(app, "表示")
        .fullscreen_with_text("フルスクリーンにする")
        .build()?;
    let window_menu = SubmenuBuilder::with_id(app, WINDOW_SUBMENU_ID, "ウィンドウ")
        .minimize_with_text("しまう")
        .maximize_with_text("拡大／縮小")
        .build()?;
    MenuBuilder::new(app)
        .items(&[&app_menu, &file_menu, &edit_menu, &view_menu, &window_menu])
        .build()
}

/// メニューの項目が選ばれたときの処理。「新しいクエリ」「タブを閉じる」は画面へ知らせ、
/// 「ウィンドウを閉じる」は、別ウィンドウ（設定・接続の編集）を開いていればそれを（保存せずに）、なければメインウィンドウを閉じる。
///
/// 引数: `app` はアプリハンドル、`event` は選ばれた項目。
pub fn handle_menu_event(app: &AppHandle, event: MenuEvent) {
    match event.id().as_ref() {
        NEW_QUERY_ID => emit_command(app, NEW_QUERY_COMMAND),
        CLOSE_TAB_ID => emit_command(app, CLOSE_TAB_COMMAND),
        CLOSE_WINDOW_ID => {
            let window = app
                .get_webview_window(MODAL_WINDOW_LABEL)
                .or_else(|| app.get_webview_window(MAIN_WINDOW_LABEL));
            if let Some(window) = window
                && let Err(err) = window.close()
            {
                tracing::warn!("ウィンドウを閉じられません: {err}");
            }
        }
        _ => {}
    }
}

/// メニューの操作を画面へ知らせる。
///
/// 引数: `app` はアプリハンドル、`command` は操作の名前。
fn emit_command(app: &AppHandle, command: &str) {
    if let Err(err) = app.emit(MENU_COMMAND_EVENT, command) {
        tracing::warn!("メニューの操作を画面へ知らせられません: {err}");
    }
}
