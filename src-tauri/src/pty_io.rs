use portable_pty::{Child, MasterPty};
use std::{
    io::{Read, Write},
    sync::mpsc,
    thread,
};

/// 返回 `bytes` 中最后一个完整 UTF-8 字符之后的偏移量。
/// 用于 PTY 输出 flush 时避免在多字节字符边界截断。
pub(crate) fn find_valid_utf8_prefix_len(bytes: &[u8]) -> usize {
    let mut i = bytes.len();
    while i > 0 {
        i -= 1;
        let byte = bytes[i];
        if byte < 0x80 {
            // ASCII，本身完整
            return bytes.len();
        } else if byte >= 0xC0 {
            // 多字节序列起始字节：检查后续延续字节是否足够
            let expected = if byte >= 0xF0 {
                4
            } else if byte >= 0xE0 {
                3
            } else {
                2
            };
            if bytes.len() - i >= expected {
                return bytes.len(); // 序列完整
            }
            return i; // 截断到该起始字节之前
        }
        // 0x80..0xBF 是延续字节，继续向前
    }
    i
}

pub(crate) struct PtyInstance {
    pub(crate) writer: Box<dyn Write + Send>,
    pub(crate) master: Box<dyn MasterPty + Send>,
    pub(crate) child: Box<dyn Child + Send + Sync>,
}

impl PtyInstance {
    // One reader per master. Consumers fan out after decoding, never read the PTY twice.
    pub(crate) fn attach(
        master: Box<dyn MasterPty + Send>,
        child: Box<dyn Child + Send + Sync>,
    ) -> Result<(Self, mpsc::Receiver<Vec<u8>>), String> {
        let writer = master.take_writer().map_err(|e| e.to_string())?;
        let mut reader = master.try_clone_reader().map_err(|e| e.to_string())?;
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let mut buf = [0; 4096];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        if tx.send(buf[..n].to_vec()).is_err() {
                            break;
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
        });
        Ok((
            Self {
                writer,
                master,
                child,
            },
            rx,
        ))
    }

    pub(crate) fn send(&mut self, data: &str) -> Result<(), String> {
        self.writer
            .write_all(data.as_bytes())
            .and_then(|_| self.writer.flush())
            .map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ansi_and_split_utf8() {
        let bytes = "\x1b[32m中🦀".as_bytes();
        for n in 0..=bytes.len() {
            assert_eq!(
                find_valid_utf8_prefix_len(&bytes[..n]),
                std::str::from_utf8(&bytes[..n]).map_or_else(|e| e.valid_up_to(), str::len)
            );
        }
    }
}
