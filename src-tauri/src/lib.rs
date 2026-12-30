use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex as StdMutex;

#[cfg(any(target_os = "macos", target_os = "windows"))]
use anyhow::Context;
use anyhow::Error;

use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::Mutex;
use types::{
    AppState, CategoryGroupInfo, Channel, ContinueWatchingEntry, CustomChannel,
    CustomChannelExtraData, EPG, EPGNotify, Filters, Group, GroupName, IdName,
    LegacyWatchProgressEntry, NetworkInfo, ProfileCounts, Settings, Source, SourceContentCounts,
    WatchProgressRecord, WatchProgressUpsert,
};

pub mod auto_refresh;
pub mod bulk_action_type;
pub mod embedded_poc;
pub mod epg;
pub mod log;
pub mod m3u;
pub mod media_type;
pub mod mpv;
pub mod restream;
pub mod settings;
pub mod share;
pub mod sort_type;
pub mod source_type;
pub mod sql;
pub mod types;
pub mod utils;
pub mod view_type;
pub mod xtream;

#[derive(Default)]
pub struct AppFullscreenState {
    enabled: AtomicBool,
    pre_fullscreen_bounds: StdMutex<Option<types::WindowBoundsState>>,
}

impl AppFullscreenState {
    pub fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::SeqCst)
    }

    pub fn set_enabled_flag(&self, val: bool) {
        self.enabled.store(val, Ordering::SeqCst);
    }

    pub fn capture_bounds_if_empty(&self, window: &tauri::WebviewWindow) {
        if let Ok(mut guard) = self.pre_fullscreen_bounds.lock() {
            if guard.is_none() {
                *guard = capture_windowed_bounds_for_restore(window);
            }
        }
    }

    pub fn seed_bounds(&self, bounds: Option<types::WindowBoundsState>) {
        if let Ok(mut guard) = self.pre_fullscreen_bounds.lock() {
            *guard = bounds;
        }
    }

    pub fn take_bounds(&self) -> Option<types::WindowBoundsState> {
        self.pre_fullscreen_bounds
            .lock()
            .ok()
            .and_then(|mut guard| guard.take())
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            } else {
                eprintln!("Single-instance callback could not find the main window");
            }
        }))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            get_m3u8,
            get_m3u8_from_link,
            play,
            get_settings,
            update_settings,
            set_remembered_volume,
            export_settings_backup,
            import_settings_backup,
            import_background_image,
            get_background_image_data,
            clear_background_image,
            get_storage_stats,
            get_profile_counts,
            search,
            cancel_search,
            bulk_update,
            get_xtream,
            refresh_source,
            cancel_source_refresh,
            get_active_source_refresh,
            get_episodes,
            favorite_channel,
            unfavorite_channel,
            source_name_exists,
            get_sources,
            delete_source,
            refresh_all,
            get_enabled_sources,
            toggle_source,
            delete_database,
            add_custom_channel,
            get_custom_channel_extra_data,
            edit_custom_channel,
            delete_custom_channel,
            add_custom_source,
            share_custom_channel,
            group_auto_complete,
            get_group_names,
            get_category_groups,
            edit_custom_channel,
            edit_custom_group,
            add_custom_group,
            delete_custom_group,
            group_not_empty,
            group_exists,
            share_custom_group,
            share_custom_source,
            import,
            channel_exists,
            update_source,
            get_epg,
            get_epg_timeline,
            get_now_next_epg,
            add_epg,
            remove_epg,
            get_epg_ids,
            on_start_check_epg,
            start_restream,
            stop_restream,
            watch_self,
            get_network_info,
            share_restream,
            add_last_watched,
            upsert_watch_progress,
            get_watch_progress,
            get_watch_progress_batch,
            get_continue_watching,
            get_series_watch_progress,
            get_next_episode_from_history,
            migrate_legacy_watch_progress,
            backup_favs,
            restore_favs,
            clear_history,
            is_container,
            cancel_play,
            hide_channel,
            hide_channels,
            hide_group,
            hide_groups,
            get_hidden_ids,
            find_title_candidates,
            remove_from_history,
            get_all_expiries,
            get_source_content_counts,
            get_all_source_content_counts,
            embedded_poc::start_embedded_player,
            embedded_poc::switch_embedded_channel,
            embedded_poc::switch_embedded_media,
            embedded_poc::open_in_external_mpv,
            embedded_poc::send_embedded_poc_ipc,
            embedded_poc::stop_embedded_poc,
            embedded_poc::resize_embedded_poc,
            embedded_poc::get_embedded_player_info,
            embedded_poc::toggle_player_fullscreen,
            embedded_poc::set_main_window_fullscreen,
            get_app_fullscreen,
            set_app_fullscreen,
            toggle_app_fullscreen,
            embedded_poc::get_overlay_top_crop,
            embedded_poc::save_external_subtitle,
            embedded_poc::get_saved_external_subtitles,
            embedded_poc::remove_external_subtitle,
            embedded_poc::fetch_playback_segments,
            embedded_poc::take_embedded_screenshot,
            get_source_refresh_status,
            get_all_source_refresh_statuses,
            trigger_auto_refresh_check,
            get_live_channel_page,
            get_adjacent_live_channel,
            open_screenshot_folder
        ])
        .setup(|app| {
            app.manage(Mutex::new(AppState {
                ..Default::default()
            }));
            app.manage(AppFullscreenState::default());
            app.manage(embedded_poc::EmbeddedPocState::new());
            let auto_refresh_coord = auto_refresh::start_auto_refresh_coordinator(app.handle().clone());
            app.manage(auto_refresh_coord);
            if let Some(window) = app.get_webview_window("main") {
                let loaded_settings = settings::get_settings().ok();
                let remember_win = loaded_settings
                    .as_ref()
                    .and_then(|s| s.remember_window_state)
                    .unwrap_or(true);
                let start_fullscreen = loaded_settings
                    .as_ref()
                    .and_then(|s| s.app_fullscreen)
                    .unwrap_or(false);

                if remember_win {
                    restore_main_window_state(&window, !start_fullscreen);
                } else {
                    let _ = settings::clear_window_state();
                }

                if start_fullscreen {
                    let seed_bounds = if remember_win {
                        settings::get_window_state()
                    } else {
                        None
                    }
                    .or_else(|| capture_windowed_bounds_for_restore(&window));
                    let fs_state = app.state::<AppFullscreenState>();
                    fs_state.seed_bounds(seed_bounds);
                    fs_state.set_enabled_flag(true);
                    let _ = window.set_fullscreen(true);
                }
                let _ = window.show();
            }
            embedded_poc::init_overlay_window(app.handle());
            Ok(())
        })
        .on_window_event(|window, event| match event {
            #[cfg(any(target_os = "macos", target_os = "windows"))]
            tauri::WindowEvent::CloseRequested { api, .. } => {
                if window.label() == "player-overlay" {
                    api.prevent_close();
                    let _ = window.hide();
                    return;
                }

                if let Some(state) = window.try_state::<embedded_poc::EmbeddedPocState>() {
                    state.stop_sync();
                }

                persist_and_cleanup_on_exit(window.app_handle());

                if let Some(overlay) = window.app_handle().get_webview_window("player-overlay") {
                    let _ = overlay.destroy();
                }

                window.app_handle().exit(0);
            }
            #[cfg(target_os = "windows")]
            tauri::WindowEvent::Focused(_) => {
                if window.label() == "player-overlay" {
                    embedded_poc::ensure_overlay_borderless_by_window(window);
                    if let Ok(raw) = window.hwnd() {
                        let h = raw.0 as usize;
                        embedded_poc::apply_overlay_client_region(h, None);
                    }
                }
            }
            #[cfg(target_os = "windows")]
            tauri::WindowEvent::Moved(_) => {
                if window.label() == "player-overlay" {
                    embedded_poc::ensure_overlay_borderless_by_window(window);
                    if let Ok(raw) = window.hwnd() {
                        let h = raw.0 as usize;
                        embedded_poc::apply_overlay_client_region(h, None);
                    }
                } else if window.label() == "main" {
                    if let Some(state) = window.try_state::<embedded_poc::EmbeddedPocState>() {
                        state.sync_overlay_position_to_main_window();
                    }
                }
            }
            #[cfg(target_os = "windows")]
            tauri::WindowEvent::Resized(_) => {
                if window.label() == "player-overlay" {
                    embedded_poc::ensure_overlay_borderless_by_window(window);
                    if let Ok(raw) = window.hwnd() {
                        let h = raw.0 as usize;
                        embedded_poc::apply_overlay_client_region(h, None);
                    }
                } else if window.label() == "main" {
                    if let Some(state) = window.try_state::<embedded_poc::EmbeddedPocState>() {
                        if window.is_minimized().unwrap_or(false) {
                            state.hide_overlay();
                        } else {
                            state.handle_main_window_resized(window);
                        }
                    }
                }
            }
            #[cfg(target_os = "windows")]
            tauri::WindowEvent::ScaleFactorChanged { .. } => {
                if window.label() == "player-overlay" {
                    embedded_poc::ensure_overlay_borderless_by_window(window);
                    if let Ok(raw) = window.hwnd() {
                        let h = raw.0 as usize;
                        embedded_poc::apply_overlay_client_region(h, None);
                    }
                } else if window.label() == "main" {
                    if let Some(state) = window.try_state::<embedded_poc::EmbeddedPocState>() {
                        state.handle_main_window_resized(window);
                    }
                }
            }
            tauri::WindowEvent::Destroyed => {
                if window.label() == "player-overlay" {
                    #[cfg(target_os = "windows")]
                    if let Ok(raw) = window.hwnd() {
                        embedded_poc::remove_overlay_subclass(raw.0 as usize);
                    }
                } else if window.label() == "main" {
                    if let Some(state) = window.try_state::<embedded_poc::EmbeddedPocState>() {
                        state.stop_sync();
                    }
                    if let Some(overlay) = window.app_handle().get_webview_window("player-overlay") {
                        let _ = overlay.destroy();
                    }
                }
            }
            _ => {}
        })
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|app, event| match event {
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => {
                let window = app.get_webview_window("main").expect("no main window");
                let _ = window.show();
                let _ = window.set_focus();
            }
            tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit => {
                if let Some(state) = app.try_state::<embedded_poc::EmbeddedPocState>() {
                    state.stop_sync();
                }
                persist_and_cleanup_on_exit(app);
                if let Some(overlay) = app.get_webview_window("player-overlay") {
                    let _ = overlay.destroy();
                }
            }
            _ => {}
        });
}

fn map_err_frontend(e: Error) -> String {
    return format!("{:?}", e);
}

#[tauri::command(async)]
fn get_m3u8(source: Source) -> Result<(), String> {
    m3u::read_m3u8(None, source, false).map_err(map_err_frontend)
}

#[tauri::command]
async fn get_m3u8_from_link(source: Source) -> Result<(), String> {
    m3u::get_m3u8_from_link(None, source, false)
        .await
        .map_err(map_err_frontend)
}

#[tauri::command]
async fn play(
    channel: Channel,
    state: State<'_, Mutex<AppState>>,
) -> Result<(), String> {
    mpv::play(channel, state)
        .await
        .map_err(map_err_frontend)
}

#[tauri::command(async)]
fn get_settings() -> Result<Settings, String> {
    settings::get_settings().map_err(map_err_frontend)
}

#[tauri::command(async)]
fn update_settings(settings: Settings) -> Result<(), String> {
    settings::update_settings(settings).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn set_remembered_volume(volume: u8) -> Result<bool, String> {
    settings::set_remembered_volume(volume).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn export_settings_backup(path: String, startup_page: Option<String>) -> Result<usize, String> {
    settings::export_settings_backup(path, startup_page).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn import_settings_backup(path: String) -> Result<types::BackupRestoreSummary, String> {
    settings::import_settings_backup(path).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn import_background_image(path: String) -> Result<String, String> {
    settings::import_background_image(path).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn get_background_image_data() -> Result<Option<String>, String> {
    settings::get_background_image_data().map_err(map_err_frontend)
}

#[tauri::command(async)]
fn clear_background_image() -> Result<(), String> {
    settings::clear_background_image().map_err(map_err_frontend)
}

#[tauri::command(async)]
fn search(filters: Filters, scope: Option<String>) -> Result<Vec<Channel>, String> {
    sql::search(filters, scope).map_err(map_err_frontend)
}

#[tauri::command]
fn cancel_search(scope: Option<String>) -> Result<(), String> {
    sql::cancel_active_searches(scope.as_deref());
    Ok(())
}

#[tauri::command(async)]
fn bulk_update(filters: Filters, action: u8) -> Result<(), String> {
    sql::bulk_update(filters, action).map_err(map_err_frontend)
}

#[tauri::command]
async fn get_xtream(app: AppHandle, source: Source) -> Result<(), String> {
    xtream::get_xtream(Some(&app), source, false)
        .await
        .map_err(map_err_frontend)
}

#[tauri::command]
async fn refresh_source(app: AppHandle, source: Source) -> Result<(), String> {
    utils::refresh_source(&app, source)
        .await
        .map_err(map_err_frontend)
}

#[tauri::command]
fn cancel_source_refresh(source_id: Option<i64>) -> bool {
    utils::cancel_source_refresh(source_id)
}

#[tauri::command]
fn get_active_source_refresh() -> Option<types::ActiveSourceRefresh> {
    utils::get_active_source_refresh()
}

#[tauri::command]
async fn refresh_all(app: AppHandle) -> Result<(), String> {
    utils::refresh_all(&app).await.map_err(map_err_frontend)
}

#[tauri::command]
fn get_source_refresh_status(
    state: State<'_, auto_refresh::AutoRefreshCoordinator>,
    source_id: i64,
) -> Result<types::SourceDeviceRefreshStatus, String> {
    Ok(state.get_status(source_id))
}

#[tauri::command]
fn get_all_source_refresh_statuses(
    state: State<'_, auto_refresh::AutoRefreshCoordinator>,
) -> Result<Vec<types::SourceDeviceRefreshStatus>, String> {
    Ok(state.get_all_statuses())
}

#[tauri::command]
fn trigger_auto_refresh_check(
    state: State<'_, auto_refresh::AutoRefreshCoordinator>,
) -> Result<(), String> {
    state.request_evaluation();
    Ok(())
}

#[tauri::command]
async fn get_episodes(channel: Channel) -> Result<(), String> {
    xtream::get_episodes(channel)
        .await
        .map_err(map_err_frontend)
}

#[tauri::command(async)]
fn favorite_channel(channel_id: i64) -> Result<(), String> {
    sql::favorite_channel(channel_id, true).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn unfavorite_channel(channel_id: i64) -> Result<(), String> {
    sql::favorite_channel(channel_id, false).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn hide_channel(id: i64, hidden: bool) -> Result<(), String> {
    sql::hide_channel(id, hidden).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn hide_channels(ids: Vec<i64>, hidden: bool) -> Result<(), String> {
    sql::hide_channels(ids, hidden).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn hide_group(id: i64, hidden: bool) -> Result<(), String> {
    sql::hide_group(id, hidden).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn hide_groups(ids: Vec<i64>, hidden: bool) -> Result<(), String> {
    sql::hide_groups(ids, hidden).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn get_hidden_ids() -> Result<types::HiddenIds, String> {
    sql::get_hidden_ids().map_err(map_err_frontend)
}

#[tauri::command(async)]
fn find_title_candidates(
    source_ids: Vec<i64>,
    media_type: u8,
    keywords: Vec<String>,
    hidden: bool,
) -> Result<Vec<types::Channel>, String> {
    sql::find_title_candidates(source_ids, media_type, keywords, hidden).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn remove_from_history(id: i64) -> Result<(), String> {
    sql::remove_last_watched(id).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn source_name_exists(name: String) -> Result<bool, String> {
    sql::source_name_exists(&name).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn get_sources() -> Result<Vec<Source>, String> {
    sql::get_sources().map_err(map_err_frontend)
}

#[tauri::command(async)]
fn get_enabled_sources() -> Result<Vec<Source>, String> {
    sql::get_enabled_sources().map_err(map_err_frontend)
}

#[tauri::command(async)]
fn delete_source(app: AppHandle, id: i64) -> Result<(), String> {
    sql::delete_source(id).map_err(map_err_frontend)?;
    if let Some(coord) = app.try_state::<auto_refresh::AutoRefreshCoordinator>() {
        coord.remove_source(id);
    }
    let _ = app.emit("source-deleted", id);
    Ok(())
}

#[tauri::command(async)]
fn toggle_source(value: bool, source_id: i64) -> Result<(), String> {
    sql::set_source_enabled(value, source_id).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn delete_database() -> Result<(), String> {
    utils::create_nuke_request().map_err(map_err_frontend)
}

#[tauri::command(async)]
fn add_custom_channel(channel: CustomChannel) -> Result<(), String> {
    sql::do_tx(|tx| sql::add_custom_channel(tx, channel)).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn edit_custom_channel(channel: CustomChannel) -> Result<(), String> {
    sql::edit_custom_channel(channel).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn delete_custom_channel(id: i64) -> Result<(), String> {
    sql::delete_custom_channel(id).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn get_custom_channel_extra_data(
    id: i64,
    group_id: Option<i64>,
) -> Result<CustomChannelExtraData, String> {
    sql::get_custom_channel_extra_data(id, group_id).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn add_custom_source(name: String) -> Result<(), String> {
    sql::do_tx(|tx| sql::create_or_find_source_by_name(tx, &mut sql::get_custom_source(name)))
        .map_err(map_err_frontend)?;
    Ok(())
}

#[tauri::command(async)]
fn share_custom_channel(channel: Channel, path: String) -> Result<(), String> {
    share::share_custom_channel(channel, path).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn group_auto_complete(query: Option<String>, source_id: i64) -> Result<Vec<IdName>, String> {
    sql::group_auto_complete(query, source_id).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn get_group_names(source_ids: Vec<i64>) -> Result<Vec<GroupName>, String> {
    sql::get_group_names(source_ids).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn get_category_groups(
    source_ids: Vec<i64>,
    media_types: Vec<u8>,
) -> Result<Vec<CategoryGroupInfo>, String> {
    sql::get_category_groups(source_ids, media_types).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn edit_custom_group(group: Group) -> Result<(), String> {
    sql::edit_custom_group(group).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn add_custom_group(group: Group) -> Result<(), String> {
    sql::do_tx(|tx| {
        sql::add_custom_group(tx, group)?;
        Ok(())
    })
    .map_err(map_err_frontend)
}

#[tauri::command(async)]
fn delete_custom_group(
    id: i64,
    new_id: Option<i64>,
    do_channels_update: bool,
) -> Result<(), String> {
    sql::delete_custom_group(id, new_id, do_channels_update).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn group_not_empty(id: i64) -> Result<bool, String> {
    sql::group_not_empty(id).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn group_exists(name: String, source_id: i64) -> Result<bool, String> {
    sql::group_exists(&name, source_id).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn share_custom_group(group: Channel, path: String) -> Result<(), String> {
    share::share_custom_group(group, path).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn share_custom_source(source: Source, path: String) -> Result<(), String> {
    share::share_custom_source(source, path).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn import(
    path: String,
    source_id: Option<i64>,
    name_override: Option<String>,
) -> Result<(), String> {
    share::import(path, source_id, name_override).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn channel_exists(name: String, url: String, source_id: i64) -> Result<bool, String> {
    sql::channel_exists(&name, &url, source_id).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn update_source(source: Source) -> Result<(), String> {
    sql::update_source(source).map_err(map_err_frontend)
}

#[tauri::command]
async fn get_epg(channel: Channel) -> Result<Vec<EPG>, String> {
    xtream::get_epg(channel).await.map_err(map_err_frontend)
}

#[tauri::command]
async fn get_epg_timeline(
    channel: Channel,
    past_hours: Option<i64>,
) -> Result<Vec<EPG>, String> {
    xtream::get_epg_timeline(channel, past_hours)
        .await
        .map_err(map_err_frontend)
}

#[tauri::command]
async fn get_now_next_epg(channel: Channel) -> Result<Vec<EPG>, String> {
    xtream::get_now_next_epg(channel)
        .await
        .map_err(map_err_frontend)
}

#[tauri::command]
async fn add_epg(
    state: State<'_, Mutex<AppState>>,
    app: AppHandle,
    epg: EPGNotify,
) -> Result<(), String> {
    epg::add_epg(state, app, epg)
        .await
        .map_err(map_err_frontend)
}

#[tauri::command(async)]
async fn remove_epg(
    state: State<'_, Mutex<AppState>>,
    app: AppHandle,
    epg_id: String,
) -> Result<(), String> {
    epg::remove_epg(state, app, epg_id)
        .await
        .map_err(map_err_frontend)
}

#[tauri::command(async)]
fn get_epg_ids() -> Result<Vec<String>, String> {
    sql::get_epg_ids().map_err(map_err_frontend)
}

#[tauri::command]
async fn on_start_check_epg(
    state: State<'_, Mutex<AppState>>,
    app: AppHandle,
) -> Result<(), String> {
    epg::on_start_check_epg(state, app)
        .await
        .map_err(map_err_frontend)
}

#[tauri::command]
async fn start_restream(
    port: u16,
    state: State<'_, Mutex<AppState>>,
    app: AppHandle,
    channel: Channel,
) -> Result<(), String> {
    crate::restream::start_restream(port, state, app, channel)
        .await
        .map_err(map_err_frontend)
}

#[tauri::command]
async fn stop_restream(state: State<'_, Mutex<AppState>>) -> Result<(), String> {
    crate::restream::stop_restream(state)
        .await
        .map_err(map_err_frontend)
}

#[tauri::command]
async fn watch_self(port: u16, state: State<'_, Mutex<AppState>>) -> Result<(), String> {
    restream::watch_self(port, state)
        .await
        .map_err(map_err_frontend)
}

#[tauri::command]
async fn get_network_info() -> Result<NetworkInfo, String> {
    restream::get_network_info().await.map_err(map_err_frontend)
}

#[tauri::command(async)]
fn share_restream(address: String, channel: Channel, path: String) -> Result<(), String> {
    restream::share_restream(address, channel, path).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn add_last_watched(id: i64) -> Result<(), String> {
    sql::add_last_watched(id).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn upsert_watch_progress(payload: WatchProgressUpsert) -> Result<(), String> {
    sql::upsert_watch_progress(payload).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn get_watch_progress(channel_id: i64) -> Result<Option<WatchProgressRecord>, String> {
    sql::get_watch_progress(channel_id).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn get_watch_progress_batch(channel_ids: Vec<i64>) -> Result<Vec<WatchProgressRecord>, String> {
    sql::get_watch_progress_batch(channel_ids).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn get_continue_watching(
    source_ids: Vec<i64>,
    limit: Option<u32>,
) -> Result<Vec<ContinueWatchingEntry>, String> {
    sql::get_continue_watching(source_ids, limit).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn get_series_watch_progress(
    source_ids: Vec<i64>,
    series_id: Option<i64>,
    series_name: Option<String>,
) -> Result<Vec<ContinueWatchingEntry>, String> {
    sql::get_series_watch_progress(source_ids, series_id, series_name).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn get_next_episode_from_history(channel_id: i64) -> Result<Option<Channel>, String> {
    sql::get_next_episode_from_history(channel_id).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn migrate_legacy_watch_progress(entries: Vec<LegacyWatchProgressEntry>) -> Result<usize, String> {
    sql::migrate_legacy_watch_progress(entries).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn backup_favs(id: i64, path: String) -> Result<(), String> {
    utils::backup_favs(id, path).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn restore_favs(id: i64, path: String) -> Result<(), String> {
    utils::restore_favs(id, path).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn clear_history() -> Result<(), String> {
    sql::clear_history().map_err(map_err_frontend)
}

#[tauri::command(async)]
fn is_container() -> bool {
    utils::is_container()
}

#[tauri::command]
async fn cancel_play(
    source_id: i64,
    channel_id: i64,
    state: State<'_, Mutex<AppState>>,
) -> Result<(), String> {
    mpv::cancel_play(source_id, channel_id.to_string(), state)
        .await
        .map_err(map_err_frontend)
}

#[tauri::command]
async fn get_all_expiries() -> Result<HashMap<i64, i64>, String> {
    xtream::get_all_expiries().await.map_err(map_err_frontend)
}

#[tauri::command(async)]
fn get_source_content_counts(source_id: i64) -> Result<SourceContentCounts, String> {
    sql::get_source_content_counts(source_id).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn get_all_source_content_counts() -> Result<HashMap<i64, SourceContentCounts>, String> {
    sql::get_all_source_content_counts().map_err(map_err_frontend)
}

#[tauri::command(async)]
fn get_live_channel_page(
    source_ids: Vec<i64>,
    group_id: Option<i64>,
    channel_id: i64,
) -> Result<Option<u16>, String> {
    sql::get_live_channel_page(source_ids, group_id, channel_id).map_err(map_err_frontend)
}

#[tauri::command(async)]
fn get_adjacent_live_channel(
    source_ids: Vec<i64>,
    group_id: Option<i64>,
    current_channel_id: Option<i64>,
    delta: i8,
) -> Result<Option<Channel>, String> {
    sql::get_adjacent_live_channel(source_ids, group_id, current_channel_id, delta)
        .map_err(map_err_frontend)
}

#[tauri::command(async)]
fn get_storage_stats() -> Result<types::StorageStats, String> {
    settings::get_storage_stats().map_err(map_err_frontend)
}

#[tauri::command(async)]
fn get_profile_counts() -> Result<ProfileCounts, String> {
    sql::get_profile_counts().map_err(map_err_frontend)
}

fn is_bounds_on_monitor(window: &tauri::WebviewWindow, saved: &types::WindowBoundsState) -> bool {
    window
        .available_monitors()
        .ok()
        .map(|monitors| {
            monitors.iter().any(|m| {
                let pos = m.position();
                let size = m.size();
                let right = pos.x + size.width as i32;
                let bottom = pos.y + size.height as i32;
                saved.x + (saved.width as i32) > pos.x + 40
                    && saved.x < right - 40
                    && saved.y + (saved.height as i32) > pos.y + 40
                    && saved.y < bottom - 40
            })
        })
        .unwrap_or(false)
}

fn apply_saved_window_bounds(
    window: &tauri::WebviewWindow,
    saved: &types::WindowBoundsState,
    apply_maximize: bool,
) {
    if saved.width < 600 || saved.height < 400 || saved.width > 7680 || saved.height > 4320 {
        return;
    }
    if window.is_maximized().unwrap_or(false) {
        let _ = window.unmaximize();
    }
    let _ = window.set_size(tauri::PhysicalSize::new(saved.width, saved.height));
    if is_bounds_on_monitor(window, saved) {
        let _ = window.set_position(tauri::PhysicalPosition::new(saved.x, saved.y));
    }
    if apply_maximize && saved.maximized {
        let _ = window.maximize();
    }
}

fn capture_windowed_bounds_for_restore(window: &tauri::WebviewWindow) -> Option<types::WindowBoundsState> {
    if window.is_fullscreen().unwrap_or(false) {
        return settings::get_window_state();
    }
    let maximized = window.is_maximized().unwrap_or(false);
    if maximized {
        if let Some(mut saved) = settings::get_window_state() {
            if saved.width >= 600 && saved.height >= 400 {
                saved.maximized = true;
                return Some(saved);
            }
        }
    }
    let (pos, size) = (window.outer_position().ok()?, window.outer_size().ok()?);
    if size.width < 600 || size.height < 400 {
        return None;
    }
    Some(types::WindowBoundsState {
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
        maximized,
    })
}

pub fn apply_os_fullscreen(
    app: &AppHandle,
    main_win: &tauri::WebviewWindow,
    fullscreen: bool,
) -> Result<bool, String> {
    let fs_state = app.try_state::<AppFullscreenState>();
    if fullscreen {
        if !main_win.is_fullscreen().unwrap_or(false) {
            if let Some(ref st) = fs_state {
                st.capture_bounds_if_empty(main_win);
            }
            let remember_win = settings::get_settings()
                .ok()
                .and_then(|s| s.remember_window_state)
                .unwrap_or(true);
            if remember_win && !main_win.is_maximized().unwrap_or(false) {
                if let Some(bounds) = capture_windowed_bounds_for_restore(main_win) {
                    let _ = settings::save_window_state(&bounds);
                }
            }
        }
        main_win
            .set_fullscreen(true)
            .map_err(|e| format!("Failed to enter fullscreen: {:?}", e))?;
        Ok(main_win.is_fullscreen().unwrap_or(true))
    } else {
        main_win
            .set_fullscreen(false)
            .map_err(|e| format!("Failed to exit fullscreen: {:?}", e))?;
        let remember_win = settings::get_settings()
            .ok()
            .and_then(|s| s.remember_window_state)
            .unwrap_or(true);
        let bounds = fs_state
            .as_ref()
            .and_then(|st| st.take_bounds())
            .or_else(|| {
                if remember_win {
                    settings::get_window_state()
                } else {
                    None
                }
            });
        if let Some(saved) = bounds {
            apply_saved_window_bounds(main_win, &saved, true);
        }
        Ok(main_win.is_fullscreen().unwrap_or(false))
    }
}

#[tauri::command]
fn get_app_fullscreen(state: State<'_, AppFullscreenState>) -> bool {
    state.is_enabled()
}

async fn set_app_fullscreen_internal(app: &AppHandle, fullscreen: bool) -> Result<bool, String> {
    let main_win = app
        .get_webview_window("main")
        .ok_or_else(|| "Main window not found".to_string())?;
    let poc_state = app.try_state::<embedded_poc::EmbeddedPocState>();
    if let Some(ref st) = poc_state {
        st.hide_overlay();
    }

    let fs_state = app.state::<AppFullscreenState>();
    fs_state.set_enabled_flag(fullscreen);
    let _ = settings::set_app_fullscreen_pref(fullscreen);

    let mut player_fs = embedded_poc::is_player_fullscreen_active();
    if !fullscreen && player_fs {
        embedded_poc::set_player_fullscreen_active(false);
        #[cfg(target_os = "windows")]
        embedded_poc::ACTIVE_IS_FULLSCREEN.store(false, Ordering::SeqCst);
        player_fs = false;
        let _ = app.emit("player-fullscreen-changed", false);
    }

    let desired_os_fs = fullscreen || player_fs;
    let current_os_fs = main_win.is_fullscreen().unwrap_or(false);
    if desired_os_fs != current_os_fs {
        apply_os_fullscreen(app, &main_win, desired_os_fs)?;
    } else if let Some(ref st) = poc_state {
        st.sync_player_layout(app);
    }

    let _ = app.emit("app-fullscreen-changed", fullscreen);
    Ok(fullscreen)
}

#[tauri::command]
async fn set_app_fullscreen(fullscreen: bool, app: AppHandle) -> Result<bool, String> {
    set_app_fullscreen_internal(&app, fullscreen).await
}

#[tauri::command]
async fn toggle_app_fullscreen(app: AppHandle) -> Result<bool, String> {
    let is_app_fs = app.state::<AppFullscreenState>().is_enabled();
    let is_os_fs = app
        .get_webview_window("main")
        .and_then(|w| w.is_fullscreen().ok())
        .unwrap_or(false);
    let target = !(is_app_fs || is_os_fs);
    set_app_fullscreen_internal(&app, target).await
}

fn restore_main_window_state(window: &tauri::WebviewWindow, apply_maximize: bool) {
    let Some(saved) = settings::get_window_state() else {
        return;
    };
    apply_saved_window_bounds(window, &saved, apply_maximize);
}

#[tauri::command]
fn open_screenshot_folder() -> Result<(), String> {
    let configured = settings::get_settings()
        .ok()
        .and_then(|s| s.screenshot_path)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let dir = match configured {
        Some(path) => std::path::PathBuf::from(path),
        None => settings::get_default_screenshot_path().map_err(map_err_frontend)?,
    };

    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Failed to access screenshot directory: {}", e))?;

    #[cfg(target_os = "windows")]
    std::process::Command::new("explorer")
        .arg(&dir)
        .spawn()
        .map_err(|e| format!("Failed to open screenshot folder: {}", e))?;

    #[cfg(target_os = "macos")]
    std::process::Command::new("open")
        .arg(&dir)
        .spawn()
        .map_err(|e| format!("Failed to open screenshot folder: {}", e))?;

    #[cfg(all(unix, not(target_os = "macos")))]
    std::process::Command::new("xdg-open")
        .arg(&dir)
        .spawn()
        .map_err(|e| format!("Failed to open screenshot folder: {}", e))?;

    Ok(())
}

fn persist_and_cleanup_on_exit(app: &AppHandle) {
    static CLEANED_ON_EXIT: std::sync::atomic::AtomicBool =
        std::sync::atomic::AtomicBool::new(false);

    let app_settings = settings::get_settings().ok();
    let remember_win = app_settings
        .as_ref()
        .and_then(|s| s.remember_window_state)
        .unwrap_or(true);

    if remember_win {
        if let Some(win) = app.get_webview_window("main") {
            let is_fs = win.is_fullscreen().unwrap_or(false);
            let is_min = win.is_minimized().unwrap_or(false);
            if !is_fs && !is_min {
                let maximized = win.is_maximized().unwrap_or(false);
                if let (Ok(pos), Ok(size)) = (win.outer_position(), win.outer_size()) {
                    if size.width >= 600 && size.height >= 400 {
                        let state = types::WindowBoundsState {
                            x: pos.x,
                            y: pos.y,
                            width: size.width,
                            height: size.height,
                            maximized,
                        };
                        let _ = settings::save_window_state(&state);
                    }
                }
            }
        }
    }

    if !CLEANED_ON_EXIT.swap(true, std::sync::atomic::Ordering::SeqCst) {
        if app_settings
            .as_ref()
            .and_then(|s| s.clear_history_on_exit)
            == Some(true)
        {
            let _ = sql::clear_history();
        }
    }
}
