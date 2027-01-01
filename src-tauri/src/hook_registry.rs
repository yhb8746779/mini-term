//! Hook 注册/卸载模块
//!
//! 提供 Tauri commands 用于一键注册/卸载 Claude Code 和 Codex 的 hook 配置，
//! 以及获取配置片段供用户手动粘贴。

mod agy;

use crate::hook_server::{HookState, HookStatusInfo};
use serde_json::Value;
use std::path::PathBuf;
use tauri::AppHandle;

/// miniterm-hook 命令的标识符，用于检测和更新已存在的 hook 条目
const HOOK_MARKER: &str = "miniterm-hook";

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HookSetupStatus {
    pub hook_binary_ready: bool,
    pub server_running: bool,
    pub claude_registered: bool,
    pub codex_registered: bool,
    pub codex_feature_enabled: bool,
    pub antigravity_registered: bool,
    pub gemini_registered: bool,
}

/// Claude Code 需要注册的 hook 事件列表
const CLAUDE_HOOK_EVENTS: &[&str] = &[
    "SessionStart",
    "SessionEnd",
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "Stop",
    "SubagentStart",
    "SubagentStop",
    "PreCompact",
    "PostCompact",
    "PermissionRequest",
    "Notification",
    "Elicitation",
];

/// Codex 需要注册的 hook 事件列表
const CODEX_HOOK_EVENTS: &[&str] = &[
    "SessionStart",
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "Stop",
    "PermissionRequest",
];

/// 获取 miniterm-hook 二进制的绝对路径
///
/// 与 Tauri sidecar 打包路径对齐（tauri.conf.json bundle.externalBin = "binaries/miniterm-hook"）：
/// - 生产 .app: `Mini-Term.app/Contents/MacOS/miniterm-hook`（Tauri bundle 阶段将
///   `src-tauri/binaries/miniterm-hook-<triple>` 复制到主 exe 同目录并去掉 triple 后缀）
/// - 生产 Windows/Linux: 主 exe 同目录的 `miniterm-hook{,.exe}`
/// - 开发模式: `target/{debug,release}/miniterm-hook{,.exe}`（Cargo 编 `[[bin]]` 默认产物，
///   与 `target/.../tauri-app` 同目录）
///
/// 三种情况都满足 `current_exe().parent().join("miniterm-hook")` 形式。
///
/// 不使用 `app.path().resource_dir()` 的原因：sidecar 与 resource 不同，sidecar 与主 exe 同目录，
/// resource 在 macOS 上位于 `Contents/Resources/`。Tauri v2 没有专门的 sidecar runtime path API，
/// 官方建议直接基于 `current_exe()` 解析。
fn get_hook_binary_path() -> Result<String, String> {
    let exe = std::env::current_exe().map_err(|e| format!("无法获取当前程序路径: {}", e))?;
    let dir = exe
        .parent()
        .ok_or_else(|| "无法获取程序所在目录".to_string())?;

    let hook_name = if cfg!(windows) {
        "miniterm-hook.exe"
    } else {
        "miniterm-hook"
    };

    let hook_path = dir.join(hook_name);
    if !hook_path.exists() {
        return Err(format!(
            "miniterm-hook 二进制未找到: {}（生产构建请确认 tauri.conf.json 的 bundle.externalBin 配置正确且 binaries/miniterm-hook-<triple> 已通过 prepare-sidecar.mjs 生成）",
            hook_path.display()
        ));
    }
    Ok(hook_path.to_string_lossy().to_string())
}

/// 按目标 shell 的引号规则安全转义路径。
///
/// 必要性：macOS/Linux 上 Mini-Term 的安装路径常带空格（用户拖到 `~/Downloads/My Apps/` 等），
/// 不转义直接拼会被 shell 拆字导致 hook 命令在 helper 启动前就失败。
///
/// 规则：
/// - Unix（Claude Code/Codex 用 `/bin/sh -c` 跑 command）：POSIX 单引号包裹；
///   内嵌单引号按经典模式 `'\''` 转义。
/// - Windows（Claude Code 在 Win 下走 `cmd.exe`）：双引号包裹；内嵌双引号转义为 `""`
///   （cmd.exe 的转义规则）。
fn shell_quote(s: &str) -> String {
    if cfg!(windows) {
        format!("\"{}\"", s.replace('"', "\"\""))
    } else {
        format!("'{}'", s.replace('\'', "'\\''"))
    }
}

/// 获取 Claude Code 配置文件路径: ~/.claude/settings.json
fn claude_settings_path() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(".claude").join("settings.json"))
}

/// 获取 Codex hook 配置文件路径: ~/.codex/hooks.json
fn codex_hooks_path() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(".codex").join("hooks.json"))
}

/// 获取 Codex 配置文件路径: ~/.codex/config.toml
fn codex_config_path() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(".codex").join("config.toml"))
}

fn file_contains_hook_marker(path: &PathBuf) -> bool {
    std::fs::read_to_string(path)
        .map(|content| content.contains(HOOK_MARKER))
        .unwrap_or(false)
}

fn claude_hook_registered() -> bool {
    claude_settings_path()
        .filter(|p| p.exists())
        .is_some_and(|p| file_contains_hook_marker(&p))
}

fn codex_hook_registered() -> bool {
    codex_hooks_path()
        .filter(|p| p.exists())
        .is_some_and(|p| file_contains_hook_marker(&p))
}

fn codex_hooks_feature_enabled() -> bool {
    let Some(path) = codex_config_path().filter(|p| p.exists()) else {
        return false;
    };
    let Ok(content) = std::fs::read_to_string(path) else {
        return false;
    };
    codex_hooks_enabled_in_config(&content)
}

fn codex_hooks_enabled_in_config(content: &str) -> bool {
    let Ok(doc) = content.parse::<toml_edit::DocumentMut>() else {
        return false;
    };
    doc.get("features")
        .and_then(|v| v.get("hooks"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}

#[cfg(test)]
mod hook_setup_tests {
    use super::codex_hooks_enabled_in_config;

    #[test]
    fn setup_check_recognizes_the_feature_written_by_registration() {
        assert!(codex_hooks_enabled_in_config("[features]\nhooks = true\n"));
        assert!(codex_hooks_enabled_in_config("[features]\nhooks = true\ncodex_hooks = false\n"));
        assert!(!codex_hooks_enabled_in_config("[features]\nhooks = false\ncodex_hooks = true\n"));
        assert!(!codex_hooks_enabled_in_config("[features]\ncodex_hooks = true\n"));
        assert!(!codex_hooks_enabled_in_config(""));
        assert!(!codex_hooks_enabled_in_config("[features"));
    }
}

fn gemini_hook_registered() -> bool {
    gemini_settings_path()
        .filter(|p| p.exists())
        .is_some_and(|p| file_contains_hook_marker(&p))
}

// ─── Claude Code hook 注册/卸载 ───

/// 为 Claude Code 构建单个 hook 条目
///
/// Claude Code 格式要求: { "matcher": "", "hooks": [{ "type": "command", "command": "..." }] }
///
/// 所有平台都对 hook_path 走 shell_quote，避免路径含空格（如 `/Applications/Mini Term.app/...`
/// 或用户自定义路径）时被 shell 拆字、helper 启动前就失败。
fn build_claude_hook_entry(hook_path: &str, event: &str) -> Value {
    let command = format!("{} {} claude", shell_quote(hook_path), event);
    serde_json::json!({
        "matcher": "",
        "hooks": [{
            "type": "command",
            "command": command
        }]
    })
}

/// 注册 Claude Code hooks 到 ~/.claude/settings.json
fn register_claude_hooks(hook_path: &str) -> Result<String, String> {
    let settings_path = claude_settings_path()
        .ok_or_else(|| "无法获取 home 目录".to_string())?;

    // 确保 .claude 目录存在
    if let Some(parent) = settings_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("创建 .claude 目录失败: {}", e))?;
    }

    // 读取现有配置
    let mut settings: Value = if settings_path.exists() {
        let content = std::fs::read_to_string(&settings_path)
            .map_err(|e| format!("读取 settings.json 失败: {}", e))?;
        serde_json::from_str(&content)
            .map_err(|e| format!("解析 settings.json 失败: {}", e))?
    } else {
        serde_json::json!({})
    };

    // 确保 hooks 对象存在
    if settings.get("hooks").is_none() {
        settings["hooks"] = serde_json::json!({});
    }

    let hooks = settings["hooks"].as_object_mut()
        .ok_or_else(|| "hooks 字段不是对象".to_string())?;

    let mut updated = 0;
    let mut added = 0;

    for event in CLAUDE_HOOK_EVENTS {
        let new_entry = build_claude_hook_entry(hook_path, event);

        if let Some(event_hooks) = hooks.get_mut(*event) {
            if let Some(arr) = event_hooks.as_array_mut() {
                // 查找已有的 miniterm-hook 条目
                // Claude Code 格式: [{ "matcher": "", "hooks": [{ "command": "..." }] }]
                let existing_idx = arr.iter().position(|entry| {
                    entry
                        .get("hooks")
                        .and_then(|h| h.as_array())
                        .map(|hooks_arr| {
                            hooks_arr.iter().any(|h| {
                                h.get("command")
                                    .and_then(|c| c.as_str())
                                    .map(|c| c.contains(HOOK_MARKER))
                                    .unwrap_or(false)
                            })
                        })
                        .unwrap_or(false)
                });

                if let Some(idx) = existing_idx {
                    arr[idx] = new_entry;
                    updated += 1;
                } else {
                    arr.push(new_entry);
                    added += 1;
                }
            }
        } else {
            hooks.insert(event.to_string(), serde_json::json!([new_entry]));
            added += 1;
        }
    }

    // 写回配置文件
    let json_str = serde_json::to_string_pretty(&settings)
        .map_err(|e| format!("序列化 settings.json 失败: {}", e))?;
    std::fs::write(&settings_path, json_str)
        .map_err(|e| format!("写入 settings.json 失败: {}", e))?;

    Ok(format!(
        "Claude Code: {} 个 hook 已添加, {} 个已更新 (共 {} 个事件)",
        added,
        updated,
        CLAUDE_HOOK_EVENTS.len()
    ))
}

/// 从 ~/.claude/settings.json 中卸载 miniterm hooks
fn unregister_claude_hooks() -> Result<String, String> {
    let settings_path = match claude_settings_path() {
        Some(p) if p.exists() => p,
        _ => return Ok("Claude Code: settings.json 不存在，无需卸载".to_string()),
    };

    let content = std::fs::read_to_string(&settings_path)
        .map_err(|e| format!("读取 settings.json 失败: {}", e))?;
    let mut settings: Value = serde_json::from_str(&content)
        .map_err(|e| format!("解析 settings.json 失败: {}", e))?;

    let mut removed = 0;

    if let Some(hooks) = settings.get_mut("hooks").and_then(|h| h.as_object_mut()) {
        for event in CLAUDE_HOOK_EVENTS {
            if let Some(event_hooks) = hooks.get_mut(*event) {
                if let Some(arr) = event_hooks.as_array_mut() {
                    let before = arr.len();
                    arr.retain(|entry| {
                        !entry
                            .get("hooks")
                            .and_then(|h| h.as_array())
                            .map(|hooks_arr| {
                                hooks_arr.iter().any(|h| {
                                    h.get("command")
                                        .and_then(|c| c.as_str())
                                        .map(|c| c.contains(HOOK_MARKER))
                                        .unwrap_or(false)
                                })
                            })
                            .unwrap_or(false)
                    });
                    removed += before - arr.len();
                }
            }
        }

        // 清理空的事件数组
        let empty_keys: Vec<String> = hooks
            .iter()
            .filter(|(_, v)| v.as_array().is_some_and(|a| a.is_empty()))
            .map(|(k, _)| k.clone())
            .collect();
        for key in empty_keys {
            hooks.remove(&key);
        }
    }

    let json_str = serde_json::to_string_pretty(&settings)
        .map_err(|e| format!("序列化 settings.json 失败: {}", e))?;
    std::fs::write(&settings_path, json_str)
        .map_err(|e| format!("写入 settings.json 失败: {}", e))?;

    Ok(format!("Claude Code: 已移除 {} 个 hook 条目", removed))
}

// ─── Codex hook 注册/卸载 ───

/// 获取 Codex 事件的超时时间
fn codex_event_timeout(event: &str) -> u64 {
    if event == "PermissionRequest" {
        600
    } else {
        30
    }
}

/// 为 Codex 构建单个 hook 条目
///
/// Codex 在 Windows 上使用 PowerShell 执行 hook 命令，需要用 call operator (`& "path"`)；
/// macOS/Linux 走 `/bin/sh -c`，POSIX 单引号包裹最稳。两边都靠 shell_quote 自动选规则。
fn build_codex_hook_entry(hook_path: &str, event: &str) -> Value {
    let command = if cfg!(windows) {
        // PowerShell call operator + 双引号包裹路径（shell_quote 默认就是双引号包裹）
        format!("& {} {} codex", shell_quote(hook_path), event)
    } else {
        format!("{} {} codex", shell_quote(hook_path), event)
    };
    serde_json::json!([{
        "hooks": [{
            "type": "command",
            "command": command,
            "timeout": codex_event_timeout(event)
        }]
    }])
}

/// 确保 Codex config.toml 中启用了 hooks feature flag
fn ensure_codex_hooks_feature() -> Result<(), String> {
    let config_path = codex_config_path()
        .ok_or_else(|| "无法获取 home 目录".to_string())?;

    // 确保 .codex 目录存在
    if let Some(parent) = config_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("创建 .codex 目录失败: {}", e))?;
    }

    // 读取或创建 config.toml
    let content = if config_path.exists() {
        std::fs::read_to_string(&config_path)
            .map_err(|e| format!("读取 config.toml 失败: {}", e))?
    } else {
        String::new()
    };

    let mut doc: toml_edit::DocumentMut = content.parse::<toml_edit::DocumentMut>()
        .map_err(|e| format!("解析 config.toml 失败: {}", e))?;

    // 确保 [features] 段落存在并设置当前 Codex 正式 hooks feature。
    if doc.get("features").is_none() {
        doc["features"] = toml_edit::Item::Table(toml_edit::Table::new());
    }
    doc["features"]["hooks"] = toml_edit::value(true);
    if doc["features"].get("codex_hooks").is_some() {
        doc["features"].as_table_like_mut().map(|table| table.remove("codex_hooks"));
    }

    std::fs::write(&config_path, doc.to_string())
        .map_err(|e| format!("写入 config.toml 失败: {}", e))?;

    Ok(())
}

/// 注册 Codex hooks 到 ~/.codex/hooks.json
fn register_codex_hooks(hook_path: &str) -> Result<String, String> {
    let hooks_path = codex_hooks_path()
        .ok_or_else(|| "无法获取 home 目录".to_string())?;

    // 确保 .codex 目录存在
    if let Some(parent) = hooks_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("创建 .codex 目录失败: {}", e))?;
    }

    // 启用 feature flag
    ensure_codex_hooks_feature()?;

    // 读取现有配置
    let mut config: Value = if hooks_path.exists() {
        let content = std::fs::read_to_string(&hooks_path)
            .map_err(|e| format!("读取 hooks.json 失败: {}", e))?;
        serde_json::from_str(&content)
            .map_err(|e| format!("解析 hooks.json 失败: {}", e))?
    } else {
        serde_json::json!({})
    };

    // 确保 hooks 对象存在
    if config.get("hooks").is_none() {
        config["hooks"] = serde_json::json!({});
    }

    let hooks = config["hooks"].as_object_mut()
        .ok_or_else(|| "hooks 字段不是对象".to_string())?;

    let mut updated = 0;
    let mut added = 0;

    for event in CODEX_HOOK_EVENTS {
        let new_entries = build_codex_hook_entry(hook_path, event);

        if let Some(event_hooks) = hooks.get_mut(*event) {
            if let Some(arr) = event_hooks.as_array_mut() {
                // 查找已有的 miniterm-hook 条目
                // Codex 格式: [ { "hooks": [{ "type": "command", "command": "..." }] } ]
                let existing_idx = arr.iter().position(|entry| {
                    entry
                        .get("hooks")
                        .and_then(|h| h.as_array())
                        .map(|hooks_arr| {
                            hooks_arr.iter().any(|h| {
                                h.get("command")
                                    .and_then(|c| c.as_str())
                                    .map(|c| c.contains(HOOK_MARKER))
                                    .unwrap_or(false)
                            })
                        })
                        .unwrap_or(false)
                });

                if let Some(idx) = existing_idx {
                    // 更新：替换整个条目
                    if let Some(new_entry) = new_entries.as_array().and_then(|a| a.first()) {
                        arr[idx] = new_entry.clone();
                        updated += 1;
                    }
                } else {
                    // 追加
                    if let Some(new_arr) = new_entries.as_array() {
                        for entry in new_arr {
                            arr.push(entry.clone());
                        }
                    }
                    added += 1;
                }
            }
        } else {
            // 创建新的事件条目
            hooks.insert(event.to_string(), new_entries);
            added += 1;
        }
    }

    // 写回配置文件
    let json_str = serde_json::to_string_pretty(&config)
        .map_err(|e| format!("序列化 hooks.json 失败: {}", e))?;
    std::fs::write(&hooks_path, json_str)
        .map_err(|e| format!("写入 hooks.json 失败: {}", e))?;

    Ok(format!(
        "Codex: {} 个 hook 已添加, {} 个已更新 (共 {} 个事件)",
        added,
        updated,
        CODEX_HOOK_EVENTS.len()
    ))
}

/// 从 ~/.codex/hooks.json 中卸载 miniterm hooks
fn unregister_codex_hooks() -> Result<String, String> {
    let hooks_path = match codex_hooks_path() {
        Some(p) if p.exists() => p,
        _ => return Ok("Codex: hooks.json 不存在，无需卸载".to_string()),
    };

    let content = std::fs::read_to_string(&hooks_path)
        .map_err(|e| format!("读取 hooks.json 失败: {}", e))?;
    let mut config: Value = serde_json::from_str(&content)
        .map_err(|e| format!("解析 hooks.json 失败: {}", e))?;

    let mut removed = 0;

    if let Some(hooks) = config.get_mut("hooks").and_then(|h| h.as_object_mut()) {
        for event in CODEX_HOOK_EVENTS {
            if let Some(event_hooks) = hooks.get_mut(*event) {
                if let Some(arr) = event_hooks.as_array_mut() {
                    let before = arr.len();
                    arr.retain(|entry| {
                        !entry
                            .get("hooks")
                            .and_then(|h| h.as_array())
                            .map(|hooks_arr| {
                                hooks_arr.iter().any(|h| {
                                    h.get("command")
                                        .and_then(|c| c.as_str())
                                        .map(|c| c.contains(HOOK_MARKER))
                                        .unwrap_or(false)
                                })
                            })
                            .unwrap_or(false)
                    });
                    removed += before - arr.len();
                }
            }
        }

        // 清理空的事件数组
        let empty_keys: Vec<String> = hooks
            .iter()
            .filter(|(_, v)| v.as_array().is_some_and(|a| a.is_empty()))
            .map(|(k, _)| k.clone())
            .collect();
        for key in empty_keys {
            hooks.remove(&key);
        }
    }

    let json_str = serde_json::to_string_pretty(&config)
        .map_err(|e| format!("序列化 hooks.json 失败: {}", e))?;
    std::fs::write(&hooks_path, json_str)
        .map_err(|e| format!("写入 hooks.json 失败: {}", e))?;

    Ok(format!("Codex: 已移除 {} 个 hook 条目", removed))
}

// ─── Gemini CLI hook 注册/卸载 ───
//
// Gemini CLI v0.26.0+ 引入了 hook 系统，配置文件位于 ~/.gemini/settings.json，
// 格式与 Claude Code 几乎一致：
//   { "hooks": { "EventName": [{ "matcher": "", "hooks": [{ "type": "command", "command": "..." }] }] } }
//
// 事件名跟 Claude 不同（SessionStart / BeforeAgent / BeforeToolSelection / BeforeTool /
// AfterModel / AfterAgent / SessionEnd），hook_server.rs 的 map_event_to_status 已识别。

/// Gemini CLI 需要注册的 hook 事件列表
const GEMINI_HOOK_EVENTS: &[&str] = &[
    "SessionStart",
    "BeforeAgent",
    "BeforeToolSelection",
    "BeforeTool",
    "AfterModel",
    "AfterAgent",
    "SessionEnd",
];

/// 获取 Gemini CLI 配置文件路径: ~/.gemini/settings.json
fn gemini_settings_path() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(".gemini").join("settings.json"))
}

/// 为 Gemini CLI 构建单个 hook 条目（结构同 Claude Code）
fn build_gemini_hook_entry(hook_path: &str, event: &str) -> Value {
    // Gemini 和 Claude Code 一样，从配置直接 exec；shell_quote 在 Win 下出双引号、
    // 在 Unix 下出 POSIX 单引号，两边都防空格路径。
    let command = format!("{} {} gemini", shell_quote(hook_path), event);
    serde_json::json!({
        "matcher": "",
        "hooks": [{
            "type": "command",
            "command": command
        }]
    })
}

fn build_remote_hook_entry(hook_path: &str, event: &str, provider: &str) -> Value {
    serde_json::json!({
        "matcher": "",
        "hooks": [{
            "type": "command",
            "command": format!("MINITERM_REMOTE_OSC=1 {} {} {}", hook_path, event, provider)
        }]
    })
}

fn build_remote_codex_hook_entry(hook_path: &str, event: &str) -> Value {
    serde_json::json!([{
        "hooks": [{
            "type": "command",
            "command": format!("MINITERM_REMOTE_OSC=1 {} {} codex", hook_path, event),
            "timeout": codex_event_timeout(event)
        }]
    }])
}

/// 注册 Gemini CLI hooks 到 ~/.gemini/settings.json
fn register_gemini_hooks(hook_path: &str) -> Result<String, String> {
    let settings_path = gemini_settings_path()
        .ok_or_else(|| "无法获取 home 目录".to_string())?;

    if let Some(parent) = settings_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("创建 .gemini 目录失败: {}", e))?;
    }

    let mut settings: Value = if settings_path.exists() {
        let content = std::fs::read_to_string(&settings_path)
            .map_err(|e| format!("读取 settings.json 失败: {}", e))?;
        serde_json::from_str(&content)
            .map_err(|e| format!("解析 settings.json 失败: {}", e))?
    } else {
        serde_json::json!({})
    };

    if settings.get("hooks").is_none() {
        settings["hooks"] = serde_json::json!({});
    }

    let hooks = settings["hooks"]
        .as_object_mut()
        .ok_or_else(|| "hooks 字段不是对象".to_string())?;

    let mut updated = 0;
    let mut added = 0;

    for event in GEMINI_HOOK_EVENTS {
        let new_entry = build_gemini_hook_entry(hook_path, event);

        if let Some(event_hooks) = hooks.get_mut(*event) {
            if let Some(arr) = event_hooks.as_array_mut() {
                let existing_idx = arr.iter().position(|entry| {
                    entry
                        .get("hooks")
                        .and_then(|h| h.as_array())
                        .map(|hooks_arr| {
                            hooks_arr.iter().any(|h| {
                                h.get("command")
                                    .and_then(|c| c.as_str())
                                    .map(|c| c.contains(HOOK_MARKER))
                                    .unwrap_or(false)
                            })
                        })
                        .unwrap_or(false)
                });

                if let Some(idx) = existing_idx {
                    arr[idx] = new_entry;
                    updated += 1;
                } else {
                    arr.push(new_entry);
                    added += 1;
                }
            }
        } else {
            hooks.insert(event.to_string(), serde_json::json!([new_entry]));
            added += 1;
        }
    }

    let json_str = serde_json::to_string_pretty(&settings)
        .map_err(|e| format!("序列化 settings.json 失败: {}", e))?;
    std::fs::write(&settings_path, json_str)
        .map_err(|e| format!("写入 settings.json 失败: {}", e))?;

    Ok(format!(
        "Gemini: {} 个 hook 已添加, {} 个已更新 (共 {} 个事件)",
        added,
        updated,
        GEMINI_HOOK_EVENTS.len()
    ))
}

/// 从 ~/.gemini/settings.json 中卸载 miniterm hooks
fn unregister_gemini_hooks() -> Result<String, String> {
    let settings_path = match gemini_settings_path() {
        Some(p) if p.exists() => p,
        _ => return Ok("Gemini: settings.json 不存在，无需卸载".to_string()),
    };

    let content = std::fs::read_to_string(&settings_path)
        .map_err(|e| format!("读取 settings.json 失败: {}", e))?;
    let mut settings: Value = serde_json::from_str(&content)
        .map_err(|e| format!("解析 settings.json 失败: {}", e))?;

    let mut removed = 0;

    if let Some(hooks) = settings.get_mut("hooks").and_then(|h| h.as_object_mut()) {
        for event in GEMINI_HOOK_EVENTS {
            if let Some(event_hooks) = hooks.get_mut(*event) {
                if let Some(arr) = event_hooks.as_array_mut() {
                    let before = arr.len();
                    arr.retain(|entry| {
                        !entry
                            .get("hooks")
                            .and_then(|h| h.as_array())
                            .map(|hooks_arr| {
                                hooks_arr.iter().any(|h| {
                                    h.get("command")
                                        .and_then(|c| c.as_str())
                                        .map(|c| c.contains(HOOK_MARKER))
                                        .unwrap_or(false)
                                })
                            })
                            .unwrap_or(false)
                    });
                    removed += before - arr.len();
                }
            }
        }
    }

    let json_str = serde_json::to_string_pretty(&settings)
        .map_err(|e| format!("序列化 settings.json 失败: {}", e))?;
    std::fs::write(&settings_path, json_str)
        .map_err(|e| format!("写入 settings.json 失败: {}", e))?;

    Ok(format!("Gemini: 已移除 {} 个 hook 条目", removed))
}

// ─── Tauri Commands ───

/// 注册 AI hooks（Claude Code + Codex + Antigravity CLI + Gemini CLI）
#[tauri::command]
pub fn register_ai_hooks(_app: AppHandle) -> Result<String, String> {
    if crate::remote_lab(&_app) { return Err("测试版不修改全局 hook".into()); }
    let hook_path = get_hook_binary_path()?;

    let mut results = Vec::new();

    match register_claude_hooks(&hook_path) {
        Ok(msg) => results.push(msg),
        Err(e) => results.push(format!("Claude Code 注册失败: {}", e)),
    }

    match register_codex_hooks(&hook_path) {
        Ok(msg) => results.push(msg),
        Err(e) => results.push(format!("Codex 注册失败: {}", e)),
    }

    results.push(agy::update(Some(&hook_path)).unwrap_or_else(|e| format!("Antigravity 配置失败: {e}")));

    match register_gemini_hooks(&hook_path) {
        Ok(msg) => results.push(msg),
        Err(e) => results.push(format!("Gemini 注册失败: {}", e)),
    }

    Ok(results.join("\n"))
}

/// 卸载 AI hooks（Claude Code + Codex + Antigravity CLI + Gemini CLI）
#[tauri::command]
pub fn unregister_ai_hooks(_app: AppHandle) -> Result<String, String> {
    if crate::remote_lab(&_app) { return Err("测试版不修改全局 hook".into()); }
    let mut results = Vec::new();

    match unregister_claude_hooks() {
        Ok(msg) => results.push(msg),
        Err(e) => results.push(format!("Claude Code 卸载失败: {}", e)),
    }

    match unregister_codex_hooks() {
        Ok(msg) => results.push(msg),
        Err(e) => results.push(format!("Codex 卸载失败: {}", e)),
    }

    results.push(agy::update(None).unwrap_or_else(|e| format!("Antigravity 配置失败: {e}")));

    match unregister_gemini_hooks() {
        Ok(msg) => results.push(msg),
        Err(e) => results.push(format!("Gemini 卸载失败: {}", e)),
    }

    Ok(results.join("\n"))
}

/// 获取 hook 配置片段供用户手动粘贴（结构化返回）
#[tauri::command]
pub fn get_hook_config_snippet(_app: AppHandle) -> Result<Value, String> {
    let hook_path = get_hook_binary_path()?;

    // Claude Code 配置片段
    let mut claude_hooks = serde_json::Map::new();
    for event in CLAUDE_HOOK_EVENTS {
        let entry = build_claude_hook_entry(&hook_path, event);
        claude_hooks.insert(event.to_string(), serde_json::json!([entry]));
    }
    let claude_snippet = serde_json::json!({
        "hooks": claude_hooks
    });
    let claude_str = serde_json::to_string_pretty(&claude_snippet)
        .map_err(|e| e.to_string())?;

    // Codex 配置片段 — 镜像 register_codex_hooks 的写入逻辑
    let mut codex_config: Value = serde_json::json!({});
    codex_config["hooks"] = serde_json::json!({});
    if let Some(hooks) = codex_config["hooks"].as_object_mut() {
        for event in CODEX_HOOK_EVENTS {
            hooks.insert(event.to_string(), build_codex_hook_entry(&hook_path, event));
        }
    }
    let codex_str = serde_json::to_string_pretty(&codex_config)
        .map_err(|e| e.to_string())?;

    // Gemini CLI 配置片段（结构同 Claude，但写入 ~/.gemini/settings.json）
    let mut gemini_hooks = serde_json::Map::new();
    for event in GEMINI_HOOK_EVENTS {
        let entry = build_gemini_hook_entry(&hook_path, event);
        gemini_hooks.insert(event.to_string(), serde_json::json!([entry]));
    }
    let gemini_snippet = serde_json::json!({ "hooks": gemini_hooks });
    let gemini_str = serde_json::to_string_pretty(&gemini_snippet)
        .map_err(|e| e.to_string())?;

    // 远端/WSL 片段不引用宿主机绝对路径，只要求用户先把同版本 helper 放入 PATH。
    let remote_hook_path = "/usr/local/bin/miniterm-hook";
    let mut remote_claude_hooks = serde_json::Map::new();
    for event in CLAUDE_HOOK_EVENTS {
        remote_claude_hooks.insert(
            event.to_string(),
            serde_json::json!([build_remote_hook_entry(remote_hook_path, event, "claude")]),
        );
    }
    let mut remote_codex_hooks = serde_json::Map::new();
    for event in CODEX_HOOK_EVENTS {
        remote_codex_hooks.insert(
            event.to_string(),
            build_remote_codex_hook_entry(remote_hook_path, event),
        );
    }
    let mut remote_gemini_hooks = serde_json::Map::new();
    for event in GEMINI_HOOK_EVENTS {
        remote_gemini_hooks.insert(
            event.to_string(),
            serde_json::json!([build_remote_hook_entry(remote_hook_path, event, "gemini")]),
        );
    }
    let remote_str = format!(
        "# 1) 将与 MiniTerm 同版本的 miniterm-hook 安装到远端\n#    sudo install -m 0755 miniterm-hook /usr/local/bin/miniterm-hook\n# 2) 将下面 JSON 分别合并到对应配置文件。命令中的 MINITERM_REMOTE_OSC=1 会强制只发送 OSC 777 状态帧，不探测 HTTP 端口。\n\n[Claude ~/.claude/settings.json]\n{}\n\n[Codex ~/.codex/hooks.json]\n{}\n\n[Codex ~/.codex/config.toml]\n[features]\nhooks = true\n\n[Gemini ~/.gemini/settings.json]\n{}\n\n[Antigravity ~/.gemini/config/hooks.json]\n{}",
        serde_json::to_string_pretty(&serde_json::json!({"hooks": remote_claude_hooks})).unwrap_or_default(),
        serde_json::to_string_pretty(&serde_json::json!({"hooks": remote_codex_hooks})).unwrap_or_default(),
        serde_json::to_string_pretty(&serde_json::json!({"hooks": remote_gemini_hooks})).unwrap_or_default(),
        serde_json::to_string_pretty(&agy::snippet(remote_hook_path, true)).unwrap_or_default(),
    );

    Ok(serde_json::json!({
        "antigravity": {
            "file": "~/.gemini/config/hooks.json",
            "content": serde_json::to_string_pretty(&agy::snippet(&hook_path, false)).unwrap_or_default()
        },
        "claude": {
            "file": "~/.claude/settings.json",
            "content": claude_str
        },
        "codex": {
            "files": [
                {
                    "file": "~/.codex/hooks.json",
                    "content": codex_str
                },
                {
                    "file": "~/.codex/config.toml",
                    "note": "追加以下内容",
                    "content": "[features]\nhooks = true"
                }
            ]
        },
        "gemini": {
            "file": "~/.gemini/settings.json",
            "content": gemini_str
        },
        "remote": {
            "file": "SSH / WSL / 堡垒机",
            "content": remote_str
        }
    }))
}

/// 获取当前 hook 状态信息
#[tauri::command]
pub fn get_hook_status(
    _app: AppHandle,
    hook_state: tauri::State<'_, HookState>,
) -> Result<HookStatusInfo, String> {
    Ok(HookStatusInfo {
        port: hook_state.get_port(),
        running: hook_state.is_server_running(),
    })
}

/// 获取 hook 整体接通状态，供首页自检和一键修复提示使用。
#[tauri::command]
pub fn get_hook_setup_status(
    _app: AppHandle,
    hook_state: tauri::State<'_, HookState>,
) -> Result<HookSetupStatus, String> {
    if crate::remote_lab(&_app) {
        return Err("测试版不读取全局 hook".into());
    }
    Ok(HookSetupStatus {
        hook_binary_ready: get_hook_binary_path().is_ok(),
        server_running: hook_state.is_server_running(),
        claude_registered: claude_hook_registered(),
        codex_registered: codex_hook_registered(),
        codex_feature_enabled: codex_hooks_feature_enabled(),
        antigravity_registered: agy::registered(),
        gemini_registered: gemini_hook_registered(),
    })
}
