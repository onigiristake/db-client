use std::sync::{Mutex, PoisonError};

use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, PhysicalSize, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder, Window, WindowEvent,
};

use crate::error::{AppError, AppResult};

pub const MAIN_WINDOW_LABEL: &str = "main";
pub const MODAL_WINDOW_LABEL: &str = "modal";
const MODAL_CLOSED_EVENT: &str = "modal-closed";
const MODAL_PAGE: &str = "index.html";
const SETTINGS_MODAL_SIZE: LogicalSize<f64> = LogicalSize {
    width: 760.0,
    height: 620.0,
};
const CONNECTION_EDITOR_MODAL_SIZE: LogicalSize<f64> = LogicalSize {
    width: 720.0,
    height: 680.0,
};
const COMPACT_SIZE: LogicalSize<f64> = LogicalSize {
    width: 720.0,
    height: 460.0,
};
const WORKSPACE_MIN_SIZE: LogicalSize<f64> = LogicalSize {
    width: 960.0,
    height: 600.0,
};
const WORKSPACE_DEFAULT_SIZE: LogicalSize<f64> = LogicalSize {
    width: 1280.0,
    height: 820.0,
};

/// 接続画面のときのウィンドウの中身の大きさ・外枠の位置・最大化していたか。
#[derive(Clone, Copy, Debug)]
struct WindowBounds {
    size: PhysicalSize<u32>,
    position: PhysicalPosition<i32>,
    maximized: bool,
}

/// 接続一覧だけの小さいウィンドウにする前の状態。接続を開いて大きさを戻すときに使う。
#[derive(Default)]
pub struct WindowModeState(Mutex<Option<WindowBounds>>);

/// メインの上に重ねて出す別ウィンドウ（モーダル）の種類。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ModalKind {
    Settings,
    ConnectionEditor,
}

impl ModalKind {
    /// 別ウィンドウの中身の大きさを返す。
    ///
    /// 戻り値: 種類ごとの中身の大きさ（論理 px）。
    fn size(self) -> LogicalSize<f64> {
        match self {
            Self::Settings => SETTINGS_MODAL_SIZE,
            Self::ConnectionEditor => CONNECTION_EDITOR_MODAL_SIZE,
        }
    }
}

/// 別ウィンドウで開く内容。種類・ウィンドウの題名と、種類ごとの情報（接続の編集なら編集する接続）を持つ。
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModalRequest {
    pub kind: ModalKind,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<serde_json::Value>,
}

/// 別ウィンドウが閉じたことをメインへ知らせる内容。保存して閉じたときは、メインに出す知らせ（「保存しました」など）を持つ。
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModalClosed {
    pub notice: Option<String>,
}

/// 開いている別ウィンドウの内容と、閉じたときにメインに出す知らせ。
#[derive(Default)]
struct ModalSlot {
    request: Option<ModalRequest>,
    notice: Option<String>,
}

/// 別ウィンドウの状態。別ウィンドウは起動時にここから内容を受け取る。内容は閉じ始めたら空にし、
/// 知らせは閉じ終えてメインへ渡したら空にする。
#[derive(Default)]
pub struct ModalState(Mutex<ModalSlot>);

impl ModalState {
    /// 開いている別ウィンドウの内容を返す。
    ///
    /// 戻り値: 内容の写し。開いていない（閉じ始めた）なら `None`。
    pub fn request(&self) -> Option<ModalRequest> {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .request
            .clone()
    }

    /// 別ウィンドウを開いた状態にする。前の知らせは消す。
    ///
    /// 引数: `request` は開く内容。
    fn open(&self, request: ModalRequest) {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = ModalSlot {
            request: Some(request),
            notice: None,
        };
    }

    /// 閉じ始めた状態にする（内容を空にする）。知らせは残す。
    fn begin_close(&self) {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .request = None;
    }

    /// 閉じたときにメインに出す知らせを覚える。
    ///
    /// 引数: `notice` は知らせ。
    fn set_notice(&self, notice: Option<String>) {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).notice = notice;
    }

    /// 閉じ終えた状態にし、メインへ知らせる内容を返す。
    ///
    /// 戻り値: 閉じたことの知らせ。
    fn finish_close(&self) -> ModalClosed {
        let slot = std::mem::take(&mut *self.0.lock().unwrap_or_else(PoisonError::into_inner));
        ModalClosed {
            notice: slot.notice,
        }
    }
}

/// ウィンドウの背景にかけた OS の効果。効果がない（`None`）ときは、画面を不透明で描く。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum WindowMaterial {
    LiquidGlass,
    Vibrancy,
    Mica,
    #[default]
    None,
}

/// メインウィンドウの背景に、OS で使えるガラスの効果をかける。メインスレッド（setup の中）で呼ぶ。
///
/// 引数: `app` はアプリハンドル。
/// 戻り値: かけた効果。ウィンドウが見つからないか、使える効果がなければ `None`。
pub fn apply_main_window_material(app: &AppHandle) -> WindowMaterial {
    match app.get_webview_window(MAIN_WINDOW_LABEL) {
        Some(window) => apply_window_material(&window),
        None => {
            tracing::warn!("メインウィンドウが見つからないため、背景の効果をかけません");
            WindowMaterial::None
        }
    }
}

/// macOS 26 以降は Liquid Glass を、それより前はすりガラス（サイドバーの素材）をかける。
///
/// 引数: `window` は対象のウィンドウ。
/// 戻り値: かけた効果。
#[cfg(target_os = "macos")]
fn apply_window_material(window: &WebviewWindow) -> WindowMaterial {
    use window_vibrancy::{
        Error, LiquidGlassOptions, NSGlassEffectViewStyle, NSVisualEffectMaterial,
        NSVisualEffectState,
    };

    match window_vibrancy::apply_liquid_glass(
        window,
        LiquidGlassOptions::new(NSGlassEffectViewStyle::Regular),
    ) {
        Ok(()) => return WindowMaterial::LiquidGlass,
        Err(Error::UnsupportedPlatformVersion(_)) => {}
        Err(err) => tracing::warn!("Liquid Glass を使えないため、すりガラスにします: {err}"),
    }
    match window_vibrancy::apply_vibrancy(
        window,
        NSVisualEffectMaterial::Sidebar,
        Some(NSVisualEffectState::FollowsWindowActiveState),
        None,
    ) {
        Ok(()) => WindowMaterial::Vibrancy,
        Err(err) => {
            tracing::warn!("すりガラスの効果を使えないため、不透明で表示します: {err}");
            WindowMaterial::None
        }
    }
}

/// Windows 11 では Mica をかける。使えない版（Windows 10 など）では何もしない。
///
/// 引数: `window` は対象のウィンドウ。
/// 戻り値: かけた効果。
#[cfg(target_os = "windows")]
fn apply_window_material(window: &WebviewWindow) -> WindowMaterial {
    match window_vibrancy::apply_mica(window, None) {
        Ok(()) => WindowMaterial::Mica,
        Err(err) => {
            tracing::info!("Mica を使えないため、不透明で表示します: {err}");
            WindowMaterial::None
        }
    }
}

/// macOS・Windows 以外では効果をかけない。
///
/// 引数: `_window` は対象のウィンドウ。
/// 戻り値: 常に `None`。
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn apply_window_material(_window: &WebviewWindow) -> WindowMaterial {
    WindowMaterial::None
}

/// 作業領域（メニューバーや Dock を除いた画面）の中央に窓を置くときの、外枠の左上の位置を返す。
/// 窓が作業領域より大きい向きは、作業領域の端に合わせる。
///
/// 引数: `area_position` は作業領域の左上、`area_size` は作業領域の大きさ、`outer` は窓の外枠の大きさ。
/// 戻り値: 外枠の左上の位置。
pub fn centered_position(
    area_position: PhysicalPosition<i32>,
    area_size: PhysicalSize<u32>,
    outer: PhysicalSize<u32>,
) -> PhysicalPosition<i32> {
    let offset = |area: u32, size: u32| i32::try_from(area.saturating_sub(size) / 2).unwrap_or(0);
    PhysicalPosition::new(
        area_position.x + offset(area_size.width, outer.width),
        area_position.y + offset(area_size.height, outer.height),
    )
}

/// 親の窓の中央に別の窓を置くときの、外枠の左上の位置を返す。作業領域からはみ出す向きは、作業領域の内側に寄せる
/// （作業領域より大きい向きは、作業領域の端に合わせる）。
///
/// 引数: `parent_position` は親の外枠の左上、`parent_size` は親の外枠の大きさ、`outer` は置く窓の外枠の大きさ、
/// `area_position` は作業領域の左上、`area_size` は作業領域の大きさ。
/// 戻り値: 外枠の左上の位置。
pub fn position_over(
    parent_position: PhysicalPosition<i32>,
    parent_size: PhysicalSize<u32>,
    outer: PhysicalSize<u32>,
    area_position: PhysicalPosition<i32>,
    area_size: PhysicalSize<u32>,
) -> PhysicalPosition<i32> {
    let axis = |parent_start: i32, parent_len: u32, len: u32, area_start: i32, area_len: u32| {
        let centered = i64::from(parent_start) + (i64::from(parent_len) - i64::from(len)) / 2;
        let start = i64::from(area_start);
        let end = start + (i64::from(area_len) - i64::from(len)).max(0);
        i32::try_from(centered.clamp(start, end)).unwrap_or(area_start)
    };
    PhysicalPosition::new(
        axis(
            parent_position.x,
            parent_size.width,
            outer.width,
            area_position.x,
            area_size.width,
        ),
        axis(
            parent_position.y,
            parent_size.height,
            outer.height,
            area_position.y,
            area_size.height,
        ),
    )
}

/// 中身の大きさを `inner` にしたときの窓を、今いるモニター（わからなければ主モニター）の作業領域の中央に置く。
/// 外枠の大きさは、今の外枠と中身の差（タイトルバーなど）を足して求める。モニターがわからなければ動かさない。
///
/// 引数: `window` は対象のウィンドウ、`inner` はこれからの中身の大きさ。
/// 戻り値: なし。ウィンドウの操作に失敗したらエラー。
fn place_centered(window: &WebviewWindow, inner: PhysicalSize<u32>) -> AppResult<()> {
    let current_inner = window.inner_size()?;
    let current_outer = window.outer_size()?;
    let outer = PhysicalSize::new(
        inner.width + current_outer.width.saturating_sub(current_inner.width),
        inner.height + current_outer.height.saturating_sub(current_inner.height),
    );
    let monitor = match window.current_monitor()? {
        Some(monitor) => Some(monitor),
        None => window.primary_monitor()?,
    };
    if let Some(monitor) = monitor {
        let area = monitor.work_area();
        window.set_position(centered_position(area.position, area.size, outer))?;
    }
    Ok(())
}

/// ウィンドウを、接続一覧だけの小さい大きさ（固定）にする。戻すときのために今の中身の大きさ・位置・最大化を覚える。
/// フルスクリーンは先に解除する。最大化の解除は macOS では動きが付くので行わず、最大化した大きさのまま覚える。
///
/// 引数: `window` は対象のウィンドウ、`state` は覚えておく場所。
/// 戻り値: なし。ウィンドウの操作に失敗したらエラー。
fn compact_window(window: &WebviewWindow, state: &WindowModeState) -> AppResult<()> {
    if window.is_fullscreen()? {
        window.set_fullscreen(false)?;
    }
    let maximized = window.is_maximized()?;
    if maximized && !cfg!(target_os = "macos") {
        window.unmaximize()?;
    }
    let bounds = WindowBounds {
        size: window.inner_size()?,
        position: window.outer_position()?,
        maximized,
    };
    *state.0.lock().unwrap_or_else(PoisonError::into_inner) = Some(bounds);
    let scale = window.scale_factor()?;
    window.set_min_size(None::<LogicalSize<f64>>)?;
    window.set_size(COMPACT_SIZE)?;
    place_centered(window, COMPACT_SIZE.to_physical(scale))?;
    window.set_resizable(false)?;
    Ok(())
}

/// ウィンドウを接続画面の大きさに戻す。覚えた大きさ・位置があればそこへ、なければ既定の大きさで作業領域の中央に置く。
/// macOS 以外で最大化していたら最大化し直す。最小サイズはここでは付けない。macOS では大きさの変更が後から反映され、
/// 先に最小サイズを付けると最小サイズまで広がる途中が見えるため、反映後に `apply_workspace_min_size` で付ける。
///
/// 引数: `window` は対象のウィンドウ、`state` は覚えておいた場所。
/// 戻り値: なし。ウィンドウの操作に失敗したらエラー。
fn expand_window(window: &WebviewWindow, state: &WindowModeState) -> AppResult<()> {
    let saved = *state.0.lock().unwrap_or_else(PoisonError::into_inner);
    window.set_resizable(true)?;
    match saved {
        Some(bounds) => {
            window.set_size(bounds.size)?;
            window.set_position(bounds.position)?;
        }
        None => {
            let scale = window.scale_factor()?;
            window.set_size(WORKSPACE_DEFAULT_SIZE)?;
            place_centered(window, WORKSPACE_DEFAULT_SIZE.to_physical(scale))?;
        }
    }
    if saved.is_some_and(|bounds| bounds.maximized) && !cfg!(target_os = "macos") {
        window.maximize()?;
    }
    Ok(())
}

/// 接続画面の最小サイズを付ける。`set_compact` で接続画面の大きさに戻し、その変更が反映されてから呼ぶ
/// （窓はもう最小サイズ以上なので、見た目は変わらない）。
///
/// 引数: `window` は対象のウィンドウ。
/// 戻り値: なし。ウィンドウの操作に失敗したらエラー。
pub fn apply_workspace_min_size(window: &WebviewWindow) -> AppResult<()> {
    window.set_min_size(Some(WORKSPACE_MIN_SIZE))?;
    Ok(())
}

/// 開いている接続の有無に合わせて、ウィンドウを接続一覧だけの小さい大きさと接続画面の大きさで切り替える。
/// メインスレッドで呼ぶと、大きさ・位置などの変更がまとめて 1 回で反映される。接続画面の大きさに戻したときは、
/// 反映後に `apply_workspace_min_size` を呼んで最小サイズを付ける。
///
/// 引数: `window` は対象のウィンドウ、`state` は小さくする前の状態を覚える場所、`compact` は小さくするか。
/// 戻り値: なし。ウィンドウの操作に失敗したらエラー。
pub fn set_compact(
    window: &WebviewWindow,
    state: &WindowModeState,
    compact: bool,
) -> AppResult<()> {
    if compact {
        compact_window(window, state)
    } else {
        expand_window(window, state)
    }
}

/// メインの上に重ねて別ウィンドウを開く。すでに開いていれば前に出す。
/// 別ウィンドウはメインの子（Windows では所有されたウィンドウ）にし、メインの中央に置く。外枠の大きさは作る前には
/// わからないので、中身の大きさで位置を決める（タイトルバーの分だけ下にずれる）。作ったあとで動かすと
/// macOS では動く様子が見えるため、作るときに位置を渡す。
///
/// 引数: `app` はアプリハンドル、`state` は別ウィンドウの状態、`request` は開く内容。
/// 戻り値: なし。前の別ウィンドウが閉じている途中のときと、ウィンドウを作れなかったときはエラー。
pub fn open_modal(app: &AppHandle, state: &ModalState, request: ModalRequest) -> AppResult<()> {
    if let Some(modal) = app.get_webview_window(MODAL_WINDOW_LABEL) {
        if state.request().is_none() {
            return Err(AppError::invalid(
                "前の画面を閉じています。少し待ってからもう一度開いてください",
            ));
        }
        modal.set_focus()?;
        return Ok(());
    }
    let main = app
        .get_webview_window(MAIN_WINDOW_LABEL)
        .ok_or_else(|| AppError::internal("メインのウィンドウが見つかりません"))?;
    let size = request.kind.size();
    let scale = main.scale_factor()?;
    let monitor = match main.current_monitor()? {
        Some(monitor) => Some(monitor),
        None => main.primary_monitor()?,
    };
    let main_position = main.outer_position()?;
    let main_size = main.outer_size()?;
    let position = match monitor {
        Some(monitor) => {
            let area = monitor.work_area();
            position_over(
                main_position,
                main_size,
                size.to_physical(scale),
                area.position,
                area.size,
            )
        }
        None => main_position,
    }
    .to_logical::<f64>(scale);
    let title = request.title.clone();
    state.open(request);
    let built =
        WebviewWindowBuilder::new(app, MODAL_WINDOW_LABEL, WebviewUrl::App(MODAL_PAGE.into()))
            .title(title)
            .inner_size(size.width, size.height)
            .position(position.x, position.y)
            .resizable(false)
            .minimizable(false)
            .maximizable(false)
            .parent(&main)
            .and_then(|builder| builder.build());
    if let Err(err) = built {
        state.finish_close();
        return Err(err.into());
    }
    Ok(())
}

/// 別ウィンドウを閉じる。閉じ終えたら、`notice` をメインへ渡す（メインが知らせとして出す）。
///
/// 引数: `app` はアプリハンドル、`state` は別ウィンドウの状態、`notice` はメインに出す知らせ（なければ `None`）。
/// 戻り値: なし。開いていなければ何もしない。閉じられなかったらエラー。
pub fn close_modal(app: &AppHandle, state: &ModalState, notice: Option<String>) -> AppResult<()> {
    let Some(modal) = app.get_webview_window(MODAL_WINDOW_LABEL) else {
        return Ok(());
    };
    state.set_notice(notice);
    modal.close()?;
    Ok(())
}

/// 別ウィンドウを開いている間、メインを操作できないようにする（モーダル）。ウィンドウの出来事ごとに呼ぶ。
/// - 別ウィンドウが閉じ始めたら開く内容を空にし、閉じ終えたらメインへ `modal-closed`（知らせ付き）を送る。
/// - メインが前に出たら別ウィンドウを前に戻し、メインを閉じようとしたら止めて別ウィンドウを前に戻す。
///
/// 引数: `window` は出来事のあったウィンドウ、`event` は出来事。
pub fn handle_window_event(window: &Window, event: &WindowEvent) {
    let app = window.app_handle();
    let state = app.state::<ModalState>();
    match (window.label(), event) {
        (MODAL_WINDOW_LABEL, WindowEvent::CloseRequested { .. }) => state.begin_close(),
        (MODAL_WINDOW_LABEL, WindowEvent::Destroyed) => {
            let closed = state.finish_close();
            if let Err(err) = app.emit_to(MAIN_WINDOW_LABEL, MODAL_CLOSED_EVENT, closed) {
                tracing::warn!("別ウィンドウを閉じたことをメインへ知らせられません: {err}");
            }
        }
        (MAIN_WINDOW_LABEL, WindowEvent::Focused(true)) => focus_modal(app, &state),
        (MAIN_WINDOW_LABEL, WindowEvent::CloseRequested { api, .. })
            if state.request().is_some() =>
        {
            api.prevent_close();
            focus_modal(app, &state);
        }
        _ => {}
    }
}

/// 別ウィンドウを開いていれば（閉じ始めていなければ）前に出す。
///
/// 引数: `app` はアプリハンドル、`state` は別ウィンドウの状態。
fn focus_modal(app: &AppHandle, state: &ModalState) {
    if state.request().is_none() {
        return;
    }
    if let Some(modal) = app.get_webview_window(MODAL_WINDOW_LABEL)
        && let Err(err) = modal.set_focus()
    {
        tracing::warn!("別ウィンドウを前に出せません: {err}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 作業領域の中央に置き、作業領域の位置のずれ（メニューバーや別のモニター）を足すことを確かめる。
    #[test]
    fn centered_position_uses_work_area() {
        let area_size = PhysicalSize::new(1920, 1080);
        let outer = PhysicalSize::new(720, 460);
        assert_eq!(
            centered_position(PhysicalPosition::new(0, 0), area_size, outer),
            PhysicalPosition::new(600, 310)
        );
        assert_eq!(
            centered_position(PhysicalPosition::new(-1920, 25), area_size, outer),
            PhysicalPosition::new(-1320, 335)
        );
    }

    /// 別ウィンドウの状態が、開く・閉じ始める・閉じ終えるの順に移り、知らせは閉じ終えるまで残ることを確かめる。
    #[test]
    fn modal_state_keeps_notice_until_closed() {
        let state = ModalState::default();
        let request = ModalRequest {
            kind: ModalKind::Settings,
            title: "設定".to_owned(),
            payload: None,
        };
        state.open(request.clone());
        assert_eq!(state.request(), Some(request));
        state.set_notice(Some("設定を保存しました".to_owned()));
        state.begin_close();
        assert_eq!(state.request(), None);
        assert_eq!(
            state.finish_close(),
            ModalClosed {
                notice: Some("設定を保存しました".to_owned())
            }
        );
        assert_eq!(state.finish_close(), ModalClosed { notice: None });
    }

    /// 親の中央に置き、作業領域の位置のずれを足すことを確かめる。
    #[test]
    fn position_over_centers_on_parent() {
        let area_position = PhysicalPosition::new(0, 25);
        let area_size = PhysicalSize::new(1920, 1055);
        assert_eq!(
            position_over(
                PhysicalPosition::new(600, 310),
                PhysicalSize::new(720, 460),
                PhysicalSize::new(760, 620),
                area_position,
                area_size
            ),
            PhysicalPosition::new(580, 230)
        );
        assert_eq!(
            position_over(
                PhysicalPosition::new(-1320, 335),
                PhysicalSize::new(720, 460),
                PhysicalSize::new(760, 620),
                PhysicalPosition::new(-1920, 25),
                area_size
            ),
            PhysicalPosition::new(-1340, 255)
        );
    }

    /// 親が作業領域の端にあるときは、作業領域の内側に寄せ、作業領域より大きい向きは端に合わせることを確かめる。
    #[test]
    fn position_over_keeps_inside_work_area() {
        let area_position = PhysicalPosition::new(0, 25);
        let area_size = PhysicalSize::new(1280, 775);
        let outer = PhysicalSize::new(760, 620);
        assert_eq!(
            position_over(
                PhysicalPosition::new(-100, 0),
                PhysicalSize::new(720, 460),
                outer,
                area_position,
                area_size
            ),
            PhysicalPosition::new(0, 25)
        );
        assert_eq!(
            position_over(
                PhysicalPosition::new(900, 600),
                PhysicalSize::new(720, 460),
                outer,
                area_position,
                area_size
            ),
            PhysicalPosition::new(520, 180)
        );
        assert_eq!(
            position_over(
                PhysicalPosition::new(100, 100),
                PhysicalSize::new(720, 460),
                PhysicalSize::new(1400, 900),
                area_position,
                area_size
            ),
            PhysicalPosition::new(0, 25)
        );
    }

    /// 窓のほうが大きい向きは、作業領域の端に合わせることを確かめる。
    #[test]
    fn centered_position_clamps_large_window() {
        assert_eq!(
            centered_position(
                PhysicalPosition::new(0, 25),
                PhysicalSize::new(1280, 775),
                PhysicalSize::new(1400, 820)
            ),
            PhysicalPosition::new(0, 25)
        );
    }
}
