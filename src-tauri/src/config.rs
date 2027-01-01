use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

// 注意：variant 顺序不可调换！untagged 按声明顺序尝试匹配
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ProjectTreeItem {
    ProjectId(String),
    Group(ProjectGroup),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectGroup {
    pub id: String,
    pub name: String,
    pub collapsed: bool,
    pub children: Vec<ProjectTreeItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OldProjectGroup {
    pub id: String,
    pub name: String,
    pub collapsed: bool,
    pub project_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    pub projects: Vec<ProjectConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_tree: Option<Vec<ProjectTreeItem>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_groups: Option<Vec<OldProjectGroup>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_ordering: Option<Vec<String>>,
    pub default_shell: String,
    pub available_shells: Vec<ShellConfig>,
    #[serde(default = "default_ui_font_size")]
    pub ui_font_size: f64,
    #[serde(default = "default_terminal_font_size")]
    pub terminal_font_size: f64,
    #[serde(default)]
    pub layout_sizes: Option<Vec<f64>>,
    #[serde(default)]
    pub middle_column_sizes: Option<Vec<f64>>,
    #[serde(default = "default_theme")]
    pub theme: String,
    #[serde(default = "default_terminal_follow_theme")]
    pub terminal_follow_theme: bool,
    #[serde(default)]
    pub terminal_disable_webgl: bool,
    #[serde(default = "default_ai_completion_popup")]
    pub ai_completion_popup: bool,
    #[serde(default = "default_ai_completion_taskbar_flash")]
    pub ai_completion_taskbar_flash: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vscode_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_font_preset: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_custom_font_family: Option<String>,
    #[serde(default = "default_codex_permission_mode")]
    pub codex_permission_mode: String,
    /// Hook server 开关：true 时启动时绑定 127.0.0.1:23456 接收 Claude/Codex/Gemini hook 事件。
    /// 默认关闭（避免 Windows 防火墙无条件弹窗），用户在设置页主动开启。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hook_enabled: Option<bool>,
    /// SSH 图片桥接：把宿主机图片投递到具备剪贴板桥接能力的沙箱，再触发 AI CLI 原生粘贴。
    #[serde(default = "default_ssh_image_bridges")]
    pub ssh_image_bridges: Vec<SshImageBridgeConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_ssh_image_bridge_id: Option<String>,
    /// 预设仅补充一次；用户删除后不在每次启动时恢复。
    #[serde(default)]
    pub ssh_image_bridge_presets_version: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedPane {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_title: Option<String>,
    pub shell_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "type")]
pub enum SavedSplitNode {
    Leaf {
        /// 旧格式（单个 pane），仅用于反序列化兼容，序列化时跳过
        #[serde(default, skip_serializing)]
        pane: Option<SavedPane>,
        /// 新格式（pane 数组），前端始终使用此字段
        #[serde(default)]
        panes: Vec<SavedPane>,
    },
    Split {
        direction: String,
        children: Vec<SavedSplitNode>,
        sizes: Vec<f64>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedTab {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_title: Option<String>,
    pub split_layout: SavedSplitNode,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedProjectLayout {
    pub tabs: Vec<SavedTab>,
    pub active_tab_index: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectConfig {
    pub id: String,
    pub name: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub macos_bookmark: Option<String>,
    #[serde(default)]
    pub saved_layout: Option<SavedProjectLayout>,
    #[serde(default)]
    pub expanded_dirs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_conversation_at: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellConfig {
    pub name: String,
    pub command: String,
    pub args: Option<Vec<String>>,
}

/// 一条 SSH 图片桥接规则。`probe_command` 是用户明确配置的远端 shell 命令，
/// 必须在桥接可用时返回 0；`{directory}` 会在执行前替换为 remote_directory。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshImageBridgeConfig {
    pub id: String,
    pub name: String,
    pub ssh_host: String,
    pub remote_directory: String,
    pub probe_command: String,
    pub file_prefix: String,
    /// 宿主机上与远端共享的目录（例如 Code Sandbox 把它映射成 /workspace/h-workspace）。
    /// 为空或目录不存在时不走共享目录，回退到 ssh 上传。
    #[serde(default = "default_host_shared_directory")]
    pub host_shared_directory: String,
    /// 远端看到的共享目录路径，与 host_shared_directory 指向同一份数据。
    #[serde(default = "default_remote_shared_directory")]
    pub remote_shared_directory: String,
    /// 共享目录下存放图片的子目录（相对路径）。
    #[serde(default = "default_shared_image_subdirectory")]
    pub shared_image_subdirectory: String,
}

fn default_host_shared_directory() -> String {
    // Windows 的 H:\workspace 在沙箱里映射为 /workspace/h-workspace（与 clipboard_path 的 WSL 约定一致）；
    // macOS 的映射目录因人而异，留空由用户在设置页填写。
    if cfg!(windows) {
        r"H:\workspace".into()
    } else {
        String::new()
    }
}

fn default_remote_shared_directory() -> String {
    "/workspace/h-workspace".into()
}

fn default_shared_image_subdirectory() -> String {
    "temp".into()
}

fn default_ui_font_size() -> f64 {
    13.0
}
fn default_terminal_font_size() -> f64 {
    14.0
}
fn default_theme() -> String {
    "auto".into()
}
fn default_terminal_follow_theme() -> bool {
    true
}
fn default_ai_completion_popup() -> bool {
    true
}
fn default_ai_completion_taskbar_flash() -> bool {
    true
}
fn default_codex_permission_mode() -> String {
    "inherit".into()
}

fn default_ssh_image_bridges() -> Vec<SshImageBridgeConfig> {
    vec![SshImageBridgeConfig {
        id: "codesandbox-ssh-4".into(),
        name: "CodeSandbox 本机沙箱".into(),
        // Windows 上沙箱别名是 `4`，macOS 上是 `claude`；逗号分隔可同时匹配多个目标。
        ssh_host: "4,claude".into(),
        remote_directory: "/workspace/clipboard".into(),
        probe_command: "test -x {directory}/bin/xclip".into(),
        file_prefix: "clipboard-".into(),
        host_shared_directory: default_host_shared_directory(),
        remote_shared_directory: default_remote_shared_directory(),
        shared_image_subdirectory: default_shared_image_subdirectory(),
    }, default_devbox_image_bridge()]
}

fn default_devbox_image_bridge() -> SshImageBridgeConfig {
    SshImageBridgeConfig {
        id: "devbox-ssh".into(),
        name: "Devbox 本机沙箱".into(),
        ssh_host: "devbox".into(),
        remote_directory: "/usr/local".into(),
        probe_command: "test -x {directory}/bin/xclip".into(),
        file_prefix: "clipboard-".into(),
        host_shared_directory: if cfg!(target_os = "macos") {
            "/Volumes/samsmobile/workspace".into()
        } else {
            String::new()
        },
        remote_shared_directory: default_remote_shared_directory(),
        shared_image_subdirectory: default_shared_image_subdirectory(),
    }
}

/// 旧版默认规则只匹配 `4`（Windows 别名），macOS 上 `ssh claude` 永远匹配不到。
/// 仅升级仍保持出厂值的默认规则，用户改过的不动。
fn migrate_ssh_image_bridges(bridges: &mut [SshImageBridgeConfig]) {
    for bridge in bridges.iter_mut() {
        if bridge.id == "codesandbox-ssh-4" && bridge.ssh_host.trim() == "4" {
            bridge.ssh_host = "4,claude".into();
        }
    }
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            projects: vec![],
            project_tree: None,
            project_groups: None,
            project_ordering: None,
            default_shell: default_shell_name(),
            available_shells: default_shells(),
            ui_font_size: default_ui_font_size(),
            terminal_font_size: default_terminal_font_size(),
            layout_sizes: None,
            middle_column_sizes: None,
            theme: default_theme(),
            terminal_follow_theme: default_terminal_follow_theme(),
            terminal_disable_webgl: false,
            ai_completion_popup: default_ai_completion_popup(),
            ai_completion_taskbar_flash: default_ai_completion_taskbar_flash(),
            vscode_path: None,
            terminal_font_preset: None,
            terminal_custom_font_family: None,
            codex_permission_mode: default_codex_permission_mode(),
            hook_enabled: None,
            ssh_image_bridges: default_ssh_image_bridges(),
            active_ssh_image_bridge_id: None,
            ssh_image_bridge_presets_version: 1,
        }
    }
}

#[cfg(target_os = "windows")]
fn default_shell_name() -> String {
    "cmd".into()
}

#[cfg(target_os = "macos")]
fn default_shell_name() -> String {
    "zsh".into()
}

#[cfg(target_os = "linux")]
fn default_shell_name() -> String {
    "bash".into()
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
fn default_shell_name() -> String {
    "sh".into()
}

#[cfg(target_os = "windows")]
fn default_shells() -> Vec<ShellConfig> {
    vec![
        ShellConfig {
            name: "cmd".into(),
            command: "cmd".into(),
            args: None,
        },
        ShellConfig {
            name: "powershell".into(),
            command: "powershell".into(),
            args: None,
        },
        ShellConfig {
            name: "pwsh".into(),
            command: "pwsh".into(),
            args: None,
        },
    ]
}

#[cfg(target_os = "macos")]
fn default_shells() -> Vec<ShellConfig> {
    vec![
        ShellConfig {
            name: "zsh".into(),
            command: "/bin/zsh".into(),
            args: Some(vec!["--login".into()]),
        },
        ShellConfig {
            name: "bash".into(),
            command: "/bin/bash".into(),
            args: Some(vec!["--login".into()]),
        },
    ]
}

#[cfg(target_os = "linux")]
fn default_shells() -> Vec<ShellConfig> {
    vec![
        ShellConfig {
            name: "bash".into(),
            command: "/bin/bash".into(),
            args: None,
        },
        ShellConfig {
            name: "zsh".into(),
            command: "/usr/bin/zsh".into(),
            args: None,
        },
        ShellConfig {
            name: "sh".into(),
            command: "/bin/sh".into(),
            args: None,
        },
    ]
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
fn default_shells() -> Vec<ShellConfig> {
    vec![ShellConfig {
        name: "sh".into(),
        command: "/bin/sh".into(),
        args: None,
    }]
}

pub(crate) fn config_path(app: &AppHandle) -> PathBuf {
    let dir = app
        .path()
        .app_data_dir()
        .expect("failed to get app data dir");
    fs::create_dir_all(&dir).ok();
    dir.join("config.json")
}

/// 将旧格式 `pane`（单个）迁移到新格式 `panes`（数组）
fn normalize_split_node(node: &mut SavedSplitNode) {
    match node {
        SavedSplitNode::Leaf { pane, panes } => {
            if let Some(p) = pane.take() {
                if panes.is_empty() {
                    panes.push(p);
                }
            }
        }
        SavedSplitNode::Split { children, .. } => {
            for child in children.iter_mut() {
                normalize_split_node(child);
            }
        }
    }
}

fn migrate_config(mut config: AppConfig) -> AppConfig {
    migrate_ssh_image_bridges(&mut config.ssh_image_bridges);
    if config.ssh_image_bridge_presets_version < 1 {
        // 测试版或用户自建的 devbox 配置保留原值及 ID，不重复添加。
        let has_devbox = config.ssh_image_bridges.iter().any(|bridge| {
            bridge.id == "devbox-ssh" || bridge.ssh_host.split(',').any(|host| host.trim() == "devbox")
        });
        if !has_devbox {
            config.ssh_image_bridges.push(default_devbox_image_bridge());
        }
        config.ssh_image_bridge_presets_version = 1;
    }
    if let Some(id) = &config.active_ssh_image_bridge_id {
        if !config.ssh_image_bridges.iter().any(|bridge| &bridge.id == id) {
            config.active_ssh_image_bridge_id = None;
        }
    }

    // 迁移 SavedSplitNode: pane → panes
    for project in config.projects.iter_mut() {
        if let Some(layout) = project.saved_layout.as_mut() {
            for tab in layout.tabs.iter_mut() {
                normalize_split_node(&mut tab.split_layout);
            }
        }
    }

    if config.project_tree.is_some() {
        config.project_groups = None;
        config.project_ordering = None;
        return config;
    }
    let groups = match config.project_groups.take() {
        Some(g) if !g.is_empty() => g,
        _ => return config,
    };
    let ordering = config.project_ordering.take().unwrap_or_default();
    let group_map: std::collections::HashMap<String, &OldProjectGroup> =
        groups.iter().map(|g| (g.id.clone(), g)).collect();

    let mut tree: Vec<ProjectTreeItem> = Vec::new();
    for item_id in &ordering {
        if let Some(old_group) = group_map.get(item_id) {
            tree.push(ProjectTreeItem::Group(ProjectGroup {
                id: old_group.id.clone(),
                name: old_group.name.clone(),
                collapsed: old_group.collapsed,
                children: old_group
                    .project_ids
                    .iter()
                    .map(|pid| ProjectTreeItem::ProjectId(pid.clone()))
                    .collect(),
            }));
        } else {
            tree.push(ProjectTreeItem::ProjectId(item_id.clone()));
        }
    }
    config.project_tree = Some(tree);
    config
}

/// 从磁盘加载并迁移配置。供后端内部调用(例如 editor.rs 读取 vscode_path)。
pub fn read_config(app: &AppHandle) -> AppConfig {
    let path = config_path(app);
    match fs::read_to_string(&path) {
        Ok(content) => migrate_config(serde_json::from_str(&content).unwrap_or_default()),
        Err(_) => migrate_config(AppConfig::default()),
    }
}

pub(crate) fn write_config(app: &AppHandle, config: &AppConfig) -> Result<(), String> {
    let path = config_path(app);
    let json = serde_json::to_string_pretty(config).map_err(|e| e.to_string())?;
    fs::write(&path, json).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn load_config(app: AppHandle) -> AppConfig {
    let config = read_config(&app);
    crate::path_access::sync_project_accesses(&app, &config.projects);
    config
}

#[tauri::command]
pub fn save_config(app: AppHandle, config: AppConfig) -> Result<(), String> {
    let t0 = std::time::Instant::now();
    let projects_count = config.projects.len();
    write_config(&app, &config)?;
    crate::path_access::sync_project_accesses(&app, &config.projects);
    crate::perf_log::log_perf(&app, "save_config", &format!(
        "projects_count={} | cost_ms={}", projects_count, t0.elapsed().as_millis()
    ));
    Ok(())
}

#[allow(dead_code)] // 留作未来 sandbox 模式启用 bookmark dance 时使用
pub fn persist_project_bookmark(
    app: &AppHandle,
    project_path: &str,
    bookmark: String,
) -> Result<(), String> {
    let mut config = read_config(app);
    let mut changed = false;
    let target = normalize_project_path(project_path);

    for project in config.projects.iter_mut() {
        if normalize_project_path(&project.path) == target {
            if project.macos_bookmark.as_deref() != Some(bookmark.as_str()) {
                project.macos_bookmark = Some(bookmark.clone());
                changed = true;
            }
            break;
        }
    }

    if !changed {
        return Ok(());
    }

    write_config(app, &config)?;
    crate::path_access::sync_project_accesses(app, &config.projects);
    Ok(())
}

fn normalize_project_path(path: &str) -> String {
    if path.is_empty() {
        return String::new();
    }

    #[cfg(windows)]
    {
        let trimmed = path.trim_end_matches(['/', '\\']);
        if trimmed.len() == 2 && trimmed.ends_with(':') {
            format!("{trimmed}\\")
        } else if trimmed.is_empty() {
            path.to_string()
        } else {
            trimmed.to_string()
        }
    }

    #[cfg(not(windows))]
    {
        if path == "/" {
            "/".to_string()
        } else {
            path.trim_end_matches('/').to_string()
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn migrates_factory_ssh_bridge_to_match_mac_alias() {
        let json = r#"{"projects":[],"defaultShell":"zsh","availableShells":[],"uiFontSize":13,"terminalFontSize":14,
            "sshImageBridges":[
                {"id":"codesandbox-ssh-4","name":"CodeSandbox 本机沙箱","sshHost":"4","remoteDirectory":"/workspace/clipboard","probeCommand":"test -x {directory}/bin/xclip","filePrefix":"clipboard-"},
                {"id":"custom","name":"自定义","sshHost":"4","remoteDirectory":"/workspace/clipboard","probeCommand":"true","filePrefix":"clipboard-"}
            ]}"#;
        let config = migrate_config(serde_json::from_str(json).unwrap());

        assert_eq!(config.ssh_image_bridges[0].ssh_host, "4,claude");
        // 用户自建的规则不动
        assert_eq!(config.ssh_image_bridges[1].ssh_host, "4");
        // 旧配置缺少共享目录字段时使用默认值
        assert_eq!(config.ssh_image_bridges[0].remote_shared_directory, "/workspace/h-workspace");
        assert_eq!(config.ssh_image_bridges[0].shared_image_subdirectory, "temp");
    }

    use super::*;

    #[test]
    fn upgrade_adds_devbox_once_and_preserves_existing_selection() {
        let mut config = AppConfig::default();
        config.ssh_image_bridges.retain(|b| b.id != "devbox-ssh");
        config.ssh_image_bridge_presets_version = 0;
        config.active_ssh_image_bridge_id = Some("codesandbox-ssh-4".into());
        let mut upgraded = migrate_config(config);
        assert_eq!(upgraded.ssh_image_bridges.len(), 2);
        assert_eq!(upgraded.active_ssh_image_bridge_id.as_deref(), Some("codesandbox-ssh-4"));
        let devbox = &upgraded.ssh_image_bridges[1];
        assert_eq!(devbox.ssh_host, "devbox");
        assert_eq!(devbox.remote_directory, "/usr/local");
        assert_eq!(devbox.probe_command, "test -x {directory}/bin/xclip");
        // Deleting a preset and reloading must not resurrect it.
        upgraded.ssh_image_bridges.pop();
        let json = serde_json::to_string(&upgraded).unwrap();
        assert_eq!(migrate_config(serde_json::from_str(&json).unwrap()).ssh_image_bridges.len(), 1);
    }

    #[test]
    fn upgrade_keeps_custom_devbox_profile_and_active_id() {
        let mut config = AppConfig::default();
        config.ssh_image_bridge_presets_version = 0;
        let devbox = &mut config.ssh_image_bridges[1];
        devbox.id = "manual-devbox".into();
        devbox.ssh_host = "another, devbox".into();
        devbox.remote_directory = "/custom/bridge".into();
        config.active_ssh_image_bridge_id = Some("manual-devbox".into());
        let upgraded = migrate_config(config);
        assert_eq!(upgraded.ssh_image_bridges.len(), 2);
        assert_eq!(upgraded.ssh_image_bridges[1].remote_directory, "/custom/bridge");
        assert_eq!(upgraded.active_ssh_image_bridge_id.as_deref(), Some("manual-devbox"));
    }

    #[test]
    fn preset_shared_paths_are_platform_specific() {
        let bridges = default_ssh_image_bridges();
        if cfg!(windows) {
            assert_eq!(bridges[0].host_shared_directory, r"H:\workspace");
            assert!(bridges[1].host_shared_directory.is_empty());
        } else if cfg!(target_os = "macos") {
            assert_eq!(bridges[1].host_shared_directory, "/Volumes/samsmobile/workspace");
        }
    }

    #[test]
    fn default_config_has_shells() {
        let config = AppConfig::default();
        assert!(!config.available_shells.is_empty());
        assert!(!config.default_shell.is_empty());
    }

    #[test]
    fn config_round_trip() {
        let mut config = AppConfig::default();
        config.active_ssh_image_bridge_id = Some(config.ssh_image_bridges[0].id.clone());
        let json = serde_json::to_string(&config).unwrap();
        let parsed: AppConfig = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.available_shells.len(), config.available_shells.len());
        assert_eq!(parsed.active_ssh_image_bridge_id, config.active_ssh_image_bridge_id);
    }

    #[test]
    fn missing_active_bridge_migrates_back_to_automatic_matching() {
        let mut config = AppConfig::default();
        config.active_ssh_image_bridge_id = Some("deleted-profile".into());
        assert!(migrate_config(config).active_ssh_image_bridge_id.is_none());
    }

    #[test]
    fn old_config_without_layout_deserializes() {
        let json = r#"{
            "projects": [{"id": "1", "name": "test", "path": "/tmp"}],
            "defaultShell": "cmd",
            "availableShells": [{"name": "cmd", "command": "cmd"}],
            "uiFontSize": 13,
            "terminalFontSize": 14
        }"#;
        let config: AppConfig = serde_json::from_str(json).unwrap();
        assert_eq!(config.projects.len(), 1);
        assert!(config.projects[0].saved_layout.is_none());
        assert!(config.active_ssh_image_bridge_id.is_none());
    }

    #[test]
    fn old_config_without_groups_deserializes() {
        let json = r#"{
            "projects": [{"id": "1", "name": "test", "path": "/tmp"}],
            "defaultShell": "cmd",
            "availableShells": [{"name": "cmd", "command": "cmd"}],
            "uiFontSize": 13,
            "terminalFontSize": 14
        }"#;
        let config: AppConfig = serde_json::from_str(json).unwrap();
        assert!(config.project_tree.is_none());
        assert!(config.project_groups.is_none());
        assert!(config.project_ordering.is_none());
    }

    #[test]
    fn layout_round_trip() {
        let layout = SavedProjectLayout {
            tabs: vec![SavedTab {
                custom_title: Some("test".into()),
                split_layout: SavedSplitNode::Split {
                    direction: "horizontal".into(),
                    children: vec![
                        SavedSplitNode::Leaf {
                            pane: None,
                            panes: vec![SavedPane {
                                shell_name: "cmd".into(), custom_title: Some("orders".into()),
                            }],
                        },
                        SavedSplitNode::Leaf {
                            pane: None,
                            panes: vec![SavedPane {
                                shell_name: "powershell".into(), custom_title: None,
                            }],
                        },
                    ],
                    sizes: vec![50.0, 50.0],
                },
            }],
            active_tab_index: 0,
        };
        let json = serde_json::to_string(&layout).unwrap();
        let parsed: SavedProjectLayout = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.tabs.len(), 1);
        assert_eq!(parsed.active_tab_index, 0);
    }

    #[test]
    fn migrate_old_groups_to_tree() {
        let json = r#"{
            "projects": [
                {"id": "p1", "name": "proj1", "path": "/tmp/1"},
                {"id": "p2", "name": "proj2", "path": "/tmp/2"}
            ],
            "projectGroups": [{"id": "g1", "name": "Group1", "collapsed": false, "projectIds": ["p1"]}],
            "projectOrdering": ["g1", "p2"],
            "defaultShell": "cmd",
            "availableShells": [{"name": "cmd", "command": "cmd"}],
            "uiFontSize": 13,
            "terminalFontSize": 14
        }"#;
        let config: AppConfig = serde_json::from_str(json).unwrap();
        let config = migrate_config(config);
        assert!(config.project_tree.is_some());
        assert!(config.project_groups.is_none());
        assert!(config.project_ordering.is_none());
        let tree = config.project_tree.unwrap();
        assert_eq!(tree.len(), 2);
    }

    #[test]
    fn nested_tree_round_trip() {
        let tree = vec![
            ProjectTreeItem::ProjectId("p1".into()),
            ProjectTreeItem::Group(ProjectGroup {
                id: "g1".into(),
                name: "Group1".into(),
                collapsed: false,
                children: vec![
                    ProjectTreeItem::ProjectId("p2".into()),
                    ProjectTreeItem::Group(ProjectGroup {
                        id: "g2".into(),
                        name: "Sub".into(),
                        collapsed: true,
                        children: vec![ProjectTreeItem::ProjectId("p3".into())],
                    }),
                ],
            }),
        ];
        let json = serde_json::to_string(&tree).unwrap();
        let parsed: Vec<ProjectTreeItem> = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.len(), 2);
    }
}
