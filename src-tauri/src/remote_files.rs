// The web client can request only directory names from a project explicitly
// selected on the Mac. It never supplies a project root or receives file bytes.
use serde::Serialize;
use std::{
    fs,
    path::{Component, Path, PathBuf},
};

#[derive(Serialize)]
pub struct Listing {
    identity: String,
    entries: Vec<(String, bool)>,
    more: bool,
}

fn allowed(s: &str) -> bool {
    let lower = s.to_lowercase();
    !s.is_empty()
        && !s.starts_with('.')
        && !s.contains(['/', '\\'])
        && !s
            .chars()
            .any(|c| c.is_control() || matches!(c,'\u{202A}'..='\u{202E}'|'\u{2066}'..='\u{2069}'))
        && !matches!(
            lower.as_str(),
            "cert"
                | "certs"
                | "target"
                | "node_modules"
                | "private"
                | "credentials"
                | "id_rsa"
                | "id_ed25519"
        )
        && ![".pem", ".key", ".p12", ".pfx", ".jks", ".mobileprovision"]
            .iter()
            .any(|ext| lower.ends_with(ext))
}
#[cfg(unix)]
fn fingerprint(m: &fs::Metadata) -> String {
    use std::os::unix::fs::MetadataExt;
    format!("{}-{}", m.dev(), m.ino())
}
#[cfg(not(unix))]
fn fingerprint(_: &fs::Metadata) -> String {
    String::new()
}

fn listing(root: &Path, folder: &str, expected: &str, start: usize) -> Result<Listing, ()> {
    if !cfg!(target_os = "macos")
        || !root.is_absolute()
        || root.parent().is_none()
        || folder.len() > 2048
        || start > 50000
    {
        return Err(());
    }
    let base = root.canonicalize().map_err(|_| ())?;
    let meta = fs::metadata(&base).map_err(|_| ())?;
    let identity = fingerprint(&meta);
    if base.parent().is_none() || !meta.is_dir() || (!expected.is_empty() && expected != identity) {
        return Err(());
    }
    let mut path = base.clone();
    for part in Path::new(folder).components() {
        let Component::Normal(name) = part else {
            return Err(());
        };
        if !allowed(name.to_str().ok_or(())?) {
            return Err(());
        }
        path.push(name);
        if !path.symlink_metadata().map_err(|_| ())?.is_dir() {
            return Err(());
        }
    }
    if path.canonicalize().map_err(|_| ())? != path {
        return Err(());
    }
    let mut entries = Vec::new();
    for e in fs::read_dir(&path).map_err(|_| ())?.take(50000).flatten() {
        let Ok(name) = e.file_name().into_string() else {
            continue;
        };
        if !allowed(&name) {
            continue;
        }
        let Ok(kind) = e.file_type() else { continue };
        if kind.is_file() || kind.is_dir() {
            entries.push((name, kind.is_dir()))
        }
    }
    if path.canonicalize().map_err(|_| ())? != path
        || fingerprint(&fs::metadata(root).map_err(|_| ())?) != identity
    {
        return Err(());
    }
    entries.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    let more = entries.len() > start + 150;
    Ok(Listing {
        identity,
        entries: entries.into_iter().skip(start).take(150).collect(),
        more,
    })
}
#[tauri::command]
pub fn remote_directory(
    app: tauri::AppHandle,
    project_id: String,
    folder: String,
    identity: String,
    start: usize,
) -> Result<Listing, String> {
    if !crate::remote_enabled(&app) {
        return Err("disabled".into());
    }
    let project = crate::config::read_config(&app)
        .projects
        .into_iter()
        .find(|p| p.id == project_id)
        .ok_or("project")?;
    listing(&PathBuf::from(project.path), &folder, &identity, start)
        .map_err(|_| "unavailable".to_string())
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    #[test]
    fn project_boundary() {
        let p = std::env::temp_dir().join(format!("mini-remote-check-{}", std::process::id()));
        fs::create_dir(&p).unwrap();
        fs::create_dir(p.join("docs")).unwrap();
        fs::write(p.join("中文 文档.md"), b"").unwrap();
        fs::write(p.join(".env"), b"").unwrap();
        std::os::unix::fs::symlink("/", p.join("outside")).unwrap();
        let l = listing(&p, "", "", 0).unwrap();
        assert_eq!(
            l.entries,
            vec![
                ("docs".to_string(), true),
                ("中文 文档.md".to_string(), false)
            ]
        );
        for x in ["/", "..", "docs/../../", "outside", ".env"] {
            assert!(listing(&p, x, &l.identity, 0).is_err())
        }
        assert!(listing(&p, "docs", "wrong", 0).is_err());
        assert!(listing(&p, "docs", &l.identity, 0).is_ok());
        fs::remove_dir_all(&p).unwrap();
    }
}

#[tauri::command]
pub async fn remote_history(app: tauri::AppHandle, project_id: String) -> Result<serde_json::Value,String> {
    if !crate::remote_enabled(&app) || !cfg!(target_os="macos") || crate::remote_lab(&app) {
        return Err("disabled".into());
    }
    let project = crate::config::read_config(&app).projects.into_iter()
        .find(|p| p.id==project_id).ok_or("project")?;
    tauri::async_runtime::spawn_blocking(move || {
        let out = std::process::Command::new("/usr/bin/python3")
            .args(["-I","-c",include_str!("remote_history.py"), &project.path])
            .current_dir("/").output().map_err(|_|"unavailable")?;
        if !out.status.success() {return Err("unavailable".to_owned());}
        serde_json::from_slice(&out.stdout).map_err(|_|"invalid".to_owned())
    }).await.map_err(|_|"unavailable".to_owned())?
}
