//! Disposable Mac-side client. Private stdio only, no Tauri startup or hooks.
#[path = "../src/pty_io.rs"]
mod pty_io;
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use pty_io::{find_valid_utf8_prefix_len, PtyInstance};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    io::{self, BufRead, Read},
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};

fn nonce() -> String {
    let mut bytes = [0; 24];
    std::fs::File::open("/dev/urandom")
        .unwrap()
        .read_exact(&mut bytes)
        .unwrap();
    base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, bytes)
}

const LIMIT: usize = 256 * 1024;
#[derive(Default)]
struct History {
    frames: VecDeque<String>,
    bytes: usize,
    seq: u64,
    closed: bool,
}
impl History {
    fn push(&mut self, data: String) {
        self.seq += 1;
        self.bytes += data.len();
        self.frames.push_back(data);
        while self.bytes > LIMIT || self.frames.len() > 2048 {
            self.bytes -= self.frames.pop_front().unwrap().len();
        }
    }
    fn since(&self, cursor: u64) -> (bool, u64, String) {
        let floor = self.seq - self.frames.len() as u64;
        let reset = cursor < floor || cursor > self.seq;
        let skip = if reset { 0 } else { (cursor - floor) as usize };
        (
            reset,
            self.seq,
            self.frames.iter().skip(skip).map(String::as_str).collect(),
        )
    }
}

const HEARTBEAT: Duration = Duration::from_secs(2);
struct Pane {
    id: String,
    number: usize,
    pty: PtyInstance,
    history: Arc<Mutex<History>>,
    shared: bool,
    grant: Option<(String, Instant)>,
    seen: Option<Instant>,
    ack: u64,
    remote_line: bool,
    local_line: bool,
}

impl Pane {
    fn spawn(number: usize) -> Self {
        let pair = native_pty_system()
            .openpty(PtySize {
                cols: 80,
                rows: 24,
                ..Default::default()
            })
            .unwrap();
        let mut cmd = CommandBuilder::new("/bin/sh");
        cmd.env_clear();
        cmd.cwd(std::env::current_dir().unwrap());
        cmd.env("PATH", "/usr/bin:/bin");
        cmd.env("HOME", std::env::current_dir().unwrap());
        cmd.env("TERM", "xterm-256color");
        cmd.arg("-c");
        // No eval, interpolation as code, history or interactive startup files.
        cmd.arg(r#"
            trap 'printf "interrupt\n"' INT
            stty -echo
            printf '\033[36mPane %s · PID %s · 就绪\033[0m\n' "$0" "$$"
            while IFS= read -r line; do
              case "$line" in
                /exit) exit 0 ;;
                /alt) printf '\033[?1049h\033[2J\033[H备用屏' ;;
                /back) printf '\033[?1049l' ;;
                /size) stty size ;;
                /long) awk 'BEGIN {for(i=1;i<=12000;i++) print i,"abcdefghijklmnopqrstuvwxyz"; print "END"}' ;;
                /stream) for i in 1 2 3 4 5; do printf 'tick-%s\n' "$i"; sleep 0.1; done ;;
                *) printf '[%s/%s] %s\n' "$0" "$$" "$line" ;;
              esac
            done
        "#);
        cmd.arg(number.to_string());
        let child = pair.slave.spawn_command(cmd).unwrap();
        drop(pair.slave);
        let (pty, rx) = PtyInstance::attach(pair.master, child).unwrap();
        let history = Arc::new(Mutex::new(History::default()));
        let output = history.clone();
        thread::spawn(move || {
            let mut buf = Vec::new();
            for chunk in rx {
                buf.extend(chunk);
                let n = find_valid_utf8_prefix_len(&buf);
                if n > 0 || buf.len() > 4 {
                    let end = if n == 0 { buf.len() } else { n };
                    let data = String::from_utf8_lossy(&buf[..end]).into_owned();
                    buf.drain(..end);
                    output.lock().unwrap().push(data);
                }
            }
            output.lock().unwrap().closed = true;
        });
        Self {
            id: nonce(),
            number,
            pty,
            history,
            shared: false,
            grant: None,
            seen: None,
            ack: 0,
            remote_line: false,
            local_line: false,
        }
    }
    fn alive(&mut self) -> bool {
        !self.history.lock().unwrap().closed && matches!(self.pty.child.try_wait(), Ok(None))
    }
    fn online(&self) -> bool {
        self.seen.is_some_and(|t| t.elapsed() < HEARTBEAT)
    }
    fn expire(&mut self) {
        if self
            .grant
            .as_ref()
            .is_some_and(|(_, until)| Instant::now() >= *until || !self.online())
        {
            self.grant = None;
        }
    }
    fn revoke(&mut self) -> Result<(), &'static str> {
        self.grant = None;
        // Only the canonical echo fixture supports clearing pending input this way.
        if self.remote_line {
            self.pty.send("\x15").map_err(|_| "io")?;
            self.remote_line = false;
        }
        Ok(())
    }
    fn handle(&mut self, local: bool, q: &Value) -> Result<Value, &'static str> {
        self.expire();
        if !local && !self.shared {
            return Err("hidden");
        }
        match q["op"].as_str().unwrap_or("") {
            "read" => {
                if !local {
                    self.seen = Some(Instant::now());
                }
                let (reset, seq, data) = self
                    .history
                    .lock()
                    .unwrap()
                    .since(q["after"].as_u64().unwrap_or(0));
                let size = self.pty.master.get_size().map_err(|_| "io")?;
                Ok(
                    json!({"reset":reset,"seq":seq,"data":data,"rows":size.rows,"cols":size.cols,
                    "grant":self.grant.as_ref().map(|g|&g.0),"ack":self.ack}),
                )
            }
            "share" | "pause" | "allow" | "readonly" if local => {
                self.revoke()?;
                if q["op"] == "allow" {
                    if self.local_line {
                        return Err("local-input");
                    }
                    if !self.shared || !self.online() {
                        return Err("offline");
                    }
                    self.grant = Some((nonce(), Instant::now() + Duration::from_secs(60)));
                    self.ack = 0;
                } else if q["op"] == "pause" || q["op"] == "share" {
                    self.shared = q["op"] == "share";
                    self.seen = None;
                }
                Ok(json!({}))
            }
            "input" => {
                let data = q["data"].as_str().ok_or("data")?;
                if data.is_empty() || data.len() > 1024 {
                    return Err("size");
                }
                let incomplete = !data.ends_with(['\r', '\n', '\x03']);
                if local {
                    self.revoke()?;
                    self.local_line = incomplete;
                } else {
                    let (key, _) = self.grant.as_ref().ok_or("readonly")?;
                    if q["grant"].as_str() != Some(key) {
                        return Err("stale");
                    }
                    let event = q["event"].as_u64().filter(|&x| x > 0).ok_or("event")?;
                    if event <= self.ack {
                        return Ok(json!({"ack":self.ack,"duplicate":true}));
                    }
                    if event != self.ack + 1 {
                        return Err("gap");
                    }
                    self.ack = event;
                    self.remote_line = incomplete;
                }
                if self.pty.send(data).is_err() {
                    self.grant = None;
                    return Err("io");
                }
                Ok(json!({"ack":self.ack}))
            }
            _ => Err("denied"),
        }
    }
}
impl Drop for Pane {
    fn drop(&mut self) {
        if matches!(self.pty.child.try_wait(), Ok(None)) {
            let _ = self.pty.child.kill();
            let _ = self.pty.child.wait();
        }
    }
}

fn route(panes: &mut [Pane], q: Value) -> Result<Value, &'static str> {
    let local = match q["role"].as_str() {
        Some("mac") => true,
        Some("phone") => false,
        _ => return Err("unpaired"),
    };
    if local && q["op"] == "unpair" {
        for p in panes {
            p.shared = false;
            p.seen = None;
            let _ = p.revoke();
        }
        return Ok(json!({}));
    }
    if q["op"] == "list" {
        let mut list = vec![];
        for p in panes {
            if p.alive() && (local || p.shared) {
                p.expire();
                list.push(
                    json!({"id":p.id,"ptyId":p.number,"paneId":format!("pane-{}",p.number),"pid":p.pty.child.process_id(),
                    "shared":p.shared,"online":p.online(),"writable":p.grant.is_some()}),
                );
            }
        }
        return Ok(json!(list));
    }
    let pane = panes
        .iter_mut()
        .find(|p| q["id"] == p.id)
        .ok_or("expired")?;
    if !pane.alive() {
        return Err("expired");
    }
    pane.handle(local, &q)
}

fn main() {
    let mut panes: Vec<_> = (1..=4).map(Pane::spawn).collect();
    for line in io::stdin().lock().lines().map_while(Result::ok) {
        let result = serde_json::from_str(&line)
            .map_err(|_| "json")
            .and_then(|q| route(&mut panes, q));
        println!("{}", result.unwrap_or_else(|e| json!({"error":e})));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_replay() {
        let mut h = History::default();
        for _ in 0..100 {
            h.push("x".repeat(4096))
        }
        assert_eq!(h.since(0), (true, 100, "x".repeat(LIMIT)));
        assert!(!h.since(36).0);
        assert!(h.since(101).0);
        assert_eq!(h.since(100).2, "");
    }
    #[test]
    fn expiry_and_instance_reuse() {
        let mut p = Pane::spawn(1);
        let old = Pane::spawn(1);
        assert_ne!(p.id, old.id);
        p.shared = true;
        p.seen = Some(Instant::now());
        p.grant = Some((nonce(), Instant::now()));
        p.expire();
        assert!(p.grant.is_none());
        assert_eq!(
            route(&mut [p], json!({"role":"phone","id":old.id,"op":"read"})),
            Err("expired")
        );
    }
}
