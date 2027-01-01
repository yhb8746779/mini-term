mod ai_sessions;
mod clipboard;
mod clipboard_path;
mod config;
mod editor;
mod fs;
mod git;
mod hook_registry;
mod hook_server;
mod path_access;
mod perf_log;
mod search;
mod process_monitor;
mod pty;
mod pty_io;
#[cfg(all(miniterm_lab, debug_assertions, target_os = "macos"))]
mod remote_smoke;
mod remote_status;
mod remote_files;
mod ssh_upload;
mod resource_limits;

use tauri::Manager;

fn remote_lab(app: &tauri::AppHandle) -> bool {
    app.config().identifier == "fun.vfuture.miniterm.remote.lab"
}

// Enrolling a Mac enables the panel only. No socket opens until the user pairs.
fn remote_enabled(app: &tauri::AppHandle) -> bool {
    remote_lab(app) || (cfg!(target_os = "macos")
        && app.config().identifier == "com.tauri-app.tauri-app"
        && config::config_path(app).with_file_name("relay-device").is_file())
}

#[tauri::command]
fn remote_available(app: tauri::AppHandle) -> bool {
    remote_enabled(&app)
}

#[tauri::command]
fn remote_relay_token(app: tauri::AppHandle) -> Result<(String, String), String> {
    if !remote_enabled(&app) { return Err("disabled".into()); }
    let file = config::config_path(&app).with_file_name("relay-device");
    let read = |path| std::fs::read_to_string(path)
        .map(|s| s.trim().to_owned()).map_err(|_| "not enrolled".to_owned());
    Ok((read(file.with_file_name("relay-origin"))?, read(file)?))
}

// Only the local board worker writes this manifest. No phone-supplied paths.
#[tauri::command]
fn remote_project_inbox(app: tauri::AppHandle) -> Vec<(String, String, String)> {
    if !remote_enabled(&app) || remote_lab(&app) { return vec![]; }
    let file = config::config_path(&app).with_file_name("mobile-projects.json");
    let Ok(bytes) = std::fs::read(file) else { return vec![] };
    let Ok(entries) = serde_json::from_slice::<Vec<(String,String,String)>>(&bytes) else { return vec![] };
    entries.into_iter().filter(|(id, name, path)| {
        let dir = std::path::Path::new(path);
        id.len() == 32 && id.bytes().all(|c| c.is_ascii_hexdigit())
            && !name.is_empty() && name.len() <= 256 && !name.chars().any(char::is_control)
            && dir.is_absolute() && dir.is_dir() && dir.canonicalize().is_ok_and(|p| p == dir)
            && std::fs::read_to_string(dir.join(".agenthub-id")).is_ok_and(|s| s == *id)
    }).collect()
}

#[tauri::command]
fn remote_live_ptys(app: tauri::AppHandle, state: tauri::State<'_, pty::PtyManager>) -> Result<Vec<(u32,u32)>, String> {
    if !remote_enabled(&app) {
        return Err("not enrolled".into());
    }
    Ok(state.get_pty_ids().into_iter()
        .filter_map(|id| state.get_child_pid(id).map(|pid| (id, pid))).collect())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let context = tauri::generate_context!();
    #[cfg(all(miniterm_lab, debug_assertions, target_os = "macos"))]
    if context.config().identifier == "fun.vfuture.miniterm.remote.lab"
        && std::env::args().nth(1).as_deref() == Some("--remote-smoke")
    {
        return remote_smoke::run();
    }
    resource_limits::raise_file_limit();
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_state_flags(tauri_plugin_window_state::StateFlags::MAXIMIZED)
                .build(),
        )
        .manage(pty::PtyManager::new())
        .manage(fs::FsWatcherManager::new())
        .manage(ai_sessions::SessionCache::new())
        .manage(git::GitRepoCache::new())
        .manage(path_access::PathAccessManager::new())
        .manage(search::SearchManager::new())
        .manage(hook_server::HookState::new())
        .setup(|app| {
            if !remote_lab(app.handle()) {
                clipboard::cleanup_old_clipboard_images();
                clipboard_path::start_cleanup();
            }
            let handle = app.handle().clone();
            let config = crate::config::read_config(&handle);
            crate::path_access::sync_project_accesses(&handle, &config.projects);
            let pty_manager = app.state::<crate::pty::PtyManager>();
            let pty_clone = pty_manager.inner().clone();
            process_monitor::start_monitor(handle.clone(), pty_clone);

            // Hook server 按需启动：仅在用户开启 hookEnabled 时绑端口，
            // 避免 Windows 防火墙在首次启动时无条件弹出授权请求。
            if config.hook_enabled.unwrap_or(false) {
                let hook_state = app.state::<crate::hook_server::HookState>();
                if let Err(e) = crate::hook_server::start_hook_server(
                    handle.clone(),
                    hook_state.inner().clone(),
                ) {
                    eprintln!("[hook-server] 启动失败: {}", e);
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            config::load_config,
            config::save_config,
            path_access::prepare_project_access,
            path_access::get_full_disk_access_status,
            path_access::recheck_full_disk_access,
            remote_available,
            remote_live_ptys,
            remote_project_inbox,
            remote_relay_token,
            remote_files::remote_directory,
            remote_files::remote_history,
            pty::create_pty,
            pty::write_pty,
            pty::resize_pty,
            pty::kill_pty,
            pty::find_idle_ptys,
            pty::close_idle_pty,
            fs::list_directory,
            fs::watch_directory,
            fs::unwatch_directory,
            fs::create_file,
            fs::create_directory,
            fs::read_file_content,
            fs::rename_entry,
            ai_sessions::get_ai_sessions,
            git::get_git_status,
            git::get_git_diff,
            git::discover_git_repos,
            git::get_git_log,
            git::get_repo_branches,
            git::get_commit_files,
            git::get_commit_file_diff,
            git::git_pull,
            git::git_push,
            editor::open_in_vscode,
            perf_log::clear_perf_log,
            perf_log::read_perf_log,
            perf_log::get_perf_log_path,
            perf_log::log_perf_from_frontend,
            clipboard::save_clipboard_rgba_image,
            clipboard_path::save_clipboard_rgba_image_for_path_paste,
            clipboard::read_clipboard_image_macos,
            clipboard::read_clipboard_image,
            clipboard_path::read_clipboard_image_for_path_paste,
            clipboard_path::copy_image_file_for_path_paste,
            process_monitor::get_pty_transport,
            ssh_upload::upload_image_over_ssh,
            ssh_upload::probe_ssh_clipboard_bridge,
            ssh_upload::stage_image_in_ssh_shared_directory,
            clipboard::read_clipboard_file_paths,
            clipboard::read_clipboard_file_paths_macos,
            clipboard::load_image_to_clipboard,
            search::start_search,
            search::cancel_search,
            hook_registry::register_ai_hooks,
            hook_registry::unregister_ai_hooks,
            hook_registry::get_hook_config_snippet,
            hook_registry::get_hook_status,
            hook_registry::get_hook_setup_status,
            hook_server::toggle_hook_server,
            hook_server::report_remote_ai_status,
        ])
        .run(context)
        .expect("error while running tauri application");
}
