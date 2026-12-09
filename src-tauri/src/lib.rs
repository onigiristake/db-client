pub mod access;
pub mod commands;
pub mod config;
pub mod db;
pub mod error;
pub mod history;
#[cfg(target_os = "macos")]
pub mod menu;
pub mod prompt;
pub mod secrets;
pub mod session;
pub mod ssh;
pub mod state;
pub mod window;

use tauri::Manager;

/// アプリを起動する。状態を用意し、フロントから呼べるコマンドを登録する。macOS ではアプリのメニューも作る。
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default().plugin(tauri_plugin_dialog::init());
    #[cfg(target_os = "macos")]
    let builder = builder
        .menu(menu::build_menu)
        .on_menu_event(menu::handle_menu_event);
    builder
        .setup(|app| {
            let mut state = state::AppState::build(app.handle())?;
            state.window_material = window::apply_main_window_material(app.handle());
            app.manage(state);
            app.manage(window::WindowModeState::default());
            app.manage(window::ModalState::default());
            Ok(())
        })
        .on_window_event(window::handle_window_event)
        .invoke_handler(tauri::generate_handler![
            commands::connections::app_info,
            commands::window::window_set_compact,
            commands::window::window_apply_workspace_min_size,
            commands::window::window_open_modal,
            commands::window::window_modal_request,
            commands::window::window_close_modal,
            commands::connections::connections_list,
            commands::connections::connection_save,
            commands::connections::connection_delete,
            commands::connections::connection_duplicate,
            commands::connections::connections_arrange,
            commands::connections::connection_test,
            commands::files::sql_file_read,
            commands::connections::secret_status,
            commands::connections::secret_clear,
            commands::connections::settings_get,
            commands::connections::settings_save,
            commands::session::session_open,
            commands::session::session_close,
            commands::session::session_set_data_edit_unlocked,
            commands::session::prompt_respond,
            commands::data::schema_databases,
            commands::data::schema_use_database,
            commands::data::schema_tables,
            commands::data::schema_table_detail,
            commands::data::schema_ddl,
            commands::data::schema_completion,
            commands::data::query_execute,
            commands::data::query_cancel,
            commands::data::table_rows,
            commands::data::table_apply_changes,
            commands::data::row_keys_get,
            commands::data::row_key_save,
            commands::data::export_query,
            commands::data::export_table,
            commands::data::export_database,
            commands::data::export_cancel,
            commands::data::export_mysqldump,
            commands::data::mysqldump_version,
            commands::history::history_list,
            commands::history::history_clear,
            commands::history::saved_query_list,
            commands::history::saved_query_save,
            commands::history::saved_query_delete,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
