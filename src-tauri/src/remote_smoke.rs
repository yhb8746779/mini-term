//! Non-GUI bundle test. The shell reads one literal line, never evaluates it.
use crate::pty_io::PtyInstance;
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use std::time::Duration;

pub fn run() {
    let pair = native_pty_system()
        .openpty(PtySize {
            rows: 24,
            cols: 80,
            ..Default::default()
        })
        .unwrap();
    let mut cmd = CommandBuilder::new("/bin/sh");
    cmd.env_clear();
    cmd.env("PATH", "/usr/bin:/bin");
    cmd.cwd(std::env::temp_dir());
    cmd.arg("-c");
    cmd.arg(r#"stty -echo; printf 'ready %s\n' "$$"; IFS= read -r line && printf 'reply %s %s\n' "$$" "$line""#);
    let child = pair.slave.spawn_command(cmd).unwrap();
    drop(pair.slave);
    let (mut instance, rx) = PtyInstance::attach(pair.master, child).unwrap();
    let pid = instance.child.process_id().unwrap();
    let mut bytes = Vec::new();
    while !bytes.contains(&b'\n') {
        bytes.extend(rx.recv_timeout(Duration::from_secs(5)).unwrap());
    }
    assert_eq!(
        String::from_utf8_lossy(&bytes).trim(),
        format!("ready {pid}")
    );
    println!("ready {pid}");
    let mut line = String::new();
    std::io::stdin().read_line(&mut line).unwrap();
    assert_eq!(line, "手机接手\n");
    instance.send(&line.replace('\n', "\r")).unwrap();
    bytes.clear();
    while !bytes.contains(&b'\n') {
        bytes.extend(rx.recv_timeout(Duration::from_secs(5)).unwrap());
    }
    let size = instance.master.get_size().unwrap();
    assert_eq!((size.cols, size.rows), (80, 24));
    assert!(instance.child.wait().unwrap().success());
    let reply = String::from_utf8(bytes).unwrap();
    assert_eq!(reply.trim(), format!("reply {pid} 手机接手"));
    print!("{reply}");
}
