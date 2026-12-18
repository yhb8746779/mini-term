//! Antigravity CLI uses named hooks, not Gemini CLI's settings.json format.
use super::{shell_quote, HOOK_MARKER};
use serde_json::{json, Value};
use std::{fs, path::PathBuf};

const EVENTS: &[&str] = &[
    "PreInvocation",
    "PostInvocation",
    "PreToolUse",
    "PostToolUse",
    "Stop",
];

fn path() -> Option<PathBuf> {
    dirs::home_dir().map(|home| home.join(".gemini/config/hooks.json"))
}

pub(super) fn snippet(helper: &str, remote: bool) -> Value {
    let prefix = if remote { "MINITERM_REMOTE_OSC=1 " } else { "" };
    let mut definition = json!({});
    for &event in EVENTS {
        let handler = json!({
            "type": "command",
            "command": format!("{prefix}{} {event} antigravity", shell_quote(helper)),
            "timeout": 3
        });
        definition[event] = match event {
            "PreToolUse" | "PostToolUse" => json!([{"matcher": "*", "hooks": [handler]}]),
            _ => json!([handler]),
        };
    }
    json!({(HOOK_MARKER): definition})
}

pub(super) fn registered() -> bool {
    let Ok(helper) = super::get_hook_binary_path() else {
        return false;
    };
    path()
        .and_then(|p| fs::read(p).ok())
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .is_some_and(|config| config[HOOK_MARKER] == snippet(&helper, false)[HOOK_MARKER])
}

fn merge(config: &mut Value, helper: Option<&str>) -> Result<bool, String> {
    let map = config.as_object_mut().ok_or("hooks.json 顶层必须是对象")?;
    if let Some(old) = map.get(HOOK_MARKER) {
        if !EVENTS.iter().any(|event| {
            let entry = &old[*event][0];
            entry
                .get("command")
                .or_else(|| entry["hooks"][0].get("command"))
                .and_then(Value::as_str)
                .is_some_and(|s| s.contains(HOOK_MARKER) && s.ends_with(" antigravity"))
        }) {
            return Err("同名 miniterm-hook 已存在，已保留原配置".into());
        }
    }
    if let Some(helper) = helper {
        let new = snippet(helper, false)[HOOK_MARKER].take();
        if map.get(HOOK_MARKER) == Some(&new) {
            return Ok(false);
        }
        map.insert(HOOK_MARKER.into(), new);
        Ok(true)
    } else {
        Ok(map.remove(HOOK_MARKER).is_some())
    }
}

pub(super) fn update(helper: Option<&str>) -> Result<String, String> {
    let file = path().ok_or("无法获取用户目录")?;
    let mut config = match fs::read(&file) {
        Ok(bytes) => {
            serde_json::from_slice(&bytes).map_err(|e| format!("解析 hooks.json 失败: {e}"))?
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!({}),
        Err(e) => return Err(e.to_string()),
    };
    if !merge(&mut config, helper)? {
        return Ok("Antigravity: 配置无需更改".into());
    }
    if let Some(dir) = file.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    fs::write(
        file,
        serde_json::to_vec_pretty(&config).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    Ok(if helper.is_some() {
        "Antigravity: 已注册"
    } else {
        "Antigravity: 已卸载"
    }
    .into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn named_hooks_preserve_neighbors_and_handle_reinstallation() {
        let original = json!({"example":{"enabled":false}});
        let mut config = original.clone();
        let helper = "/Apps/Mini Term/miniterm-hook";
        assert!(merge(&mut config, Some(helper)).unwrap());
        assert!(!merge(&mut config, Some(helper)).unwrap());
        let hooks = &config[HOOK_MARKER];
        assert_eq!(hooks["PreToolUse"][0]["hooks"][0]["type"], "command");
        assert_eq!(
            hooks["Stop"][0]["command"],
            format!("{} Stop antigravity", shell_quote(helper))
        );
        assert!(merge(&mut config, Some("/new/miniterm-hook")).unwrap());
        assert!(merge(&mut config, None).unwrap());
        assert_eq!(config, original);
        let mut conflict = json!({(HOOK_MARKER): {"enabled":false}});
        assert!(merge(&mut conflict, Some(helper)).is_err());
        assert!(merge(&mut conflict, None).is_err());
        let remote = snippet(helper, true);
        assert!(remote[HOOK_MARKER]["PreInvocation"][0]["command"]
            .as_str()
            .unwrap()
            .starts_with("MINITERM_REMOTE_OSC=1 "));
    }
}
