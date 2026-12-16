// 实验：ConPTY 里交互式起 claude，强制终端图片，看它会不会输出图片序列(iTerm2 1337 / Kitty _G)。
// 用法：cargo run --example pty_claude_img -- <cwd> <prompt> [ENV=VAL ...]
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use std::io::{Read, Write};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let cwd = &args[1];
    let prompt = &args[2];
    let sys = native_pty_system();
    let pair = sys.openpty(PtySize { rows: 40, cols: 120, pixel_width: 0, pixel_height: 0 }).expect("openpty");
    let mut cmd = CommandBuilder::new(std::env::var("ComSpec").unwrap_or("cmd.exe".into()));
    cmd.args(["/c", "claude", "--model", "haiku", prompt]);
    for (k, v) in std::env::vars() {
        cmd.env(k, v);
    }
    for kv in &args[3..] {
        if let Some((k, v)) = kv.split_once('=') {
            cmd.env(k, v);
        }
    }
    cmd.cwd(cwd);
    let mut child = pair.slave.spawn_command(cmd).expect("spawn");
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().expect("reader");
    let mut writer = pair.master.take_writer().expect("writer");
    let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut buf = [0u8; 65536];
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 || tx.send(buf[..n].to_vec()).is_err() {
                break;
            }
        }
    });
    let mut out: Vec<u8> = Vec::new();
    let t0 = std::time::Instant::now();
    let mut trusted = false;
    let mut scanned = 0usize; // 已检查过查询的位置
    let mut answered: Vec<String> = Vec::new();
    while t0.elapsed() < std::time::Duration::from_secs(70) {
        if let Ok(b) = rx.recv_timeout(std::time::Duration::from_millis(300)) {
            out.extend(b);
            let s = String::from_utf8_lossy(&out).to_string();
            // 模仿 xterm.js 回答终端查询，否则 claude 卡在等回复
            let fresh = &s[scanned.min(s.len())..];
            let xtv = format!("\x1bP>|{}\x1b\\", std::env::var("XTV").unwrap_or("xterm.js(6.1.0)".into()));
            let replies: [(&str, &str); 6] = [
                ("\x1b[>0q", xtv.as_str()),
                ("\x1b[>q", xtv.as_str()),
                ("\x1b[c", "\x1b[?62;4;22c"),
                ("\x1b[16t", "\x1b[6;20;9t"),
                ("\x1b[14t", "\x1b[4;800;1080t"),
                ("\x1b[6n", "\x1b[1;1R"),
            ];
            for (q, r) in replies {
                if fresh.contains(q) {
                    let _ = writer.write_all(r.as_bytes());
                    answered.push(q.escape_debug().to_string());
                }
            }
            if fresh.contains("$p") {
                // DECRQM：一律答"支持/已设置"
                for m in ["2026", "2027", "2031", "1004", "2004"] {
                    if fresh.contains(&format!("\x1b[?{m}$p")) {
                        let _ = writer.write_all(format!("\x1b[?{m};2$y").as_bytes());
                        answered.push(format!("DECRQM {m}"));
                    }
                }
            }
            scanned = s.len();
            // 首次进目录的"信任此文件夹"确认 → 回车
            if !trusted && s.contains("safety") {
                trusted = true;
                std::thread::sleep(std::time::Duration::from_millis(400));
                let _ = writer.write_all(b"\x1b[B"); // 默认选中 "No, exit" → 先下移到 "Yes"
                std::thread::sleep(std::time::Duration::from_millis(300));
                let _ = writer.write_all(b"\r");
            }
        }
    }
    let _ = child.kill();
    let s = String::from_utf8_lossy(&out);
    println!("bytes={} has1337={} hasKittyG={} hasFilePart={}", out.len(), s.contains("]1337;File"), s.contains("\x1b_G"), s.contains("1337;FilePart"));
    // 打印 claude 发出的终端查询(它在等终端回答什么)
    let mut qs: Vec<String> = Vec::new();
    for pat in ["\x1b[>q", "\x1b[>0q", "\x1b[c", "\x1b[>c", "\x1b[16t", "\x1b[14t", "\x1b[?2026$p", "\x1b_Gi="] {
        if s.contains(pat) {
            qs.push(pat.escape_debug().to_string());
        }
    }
    println!("queries: {qs:?}");
    println!("answered: {answered:?}");
    if let Some(i) = s.find("]1337;File") {
        println!("first image seq: {}", s[i.saturating_sub(2)..(i + 160).min(s.len())].escape_debug());
    }
    std::fs::write(std::env::temp_dir().join("pty_claude_img.out"), &out).ok();
}
