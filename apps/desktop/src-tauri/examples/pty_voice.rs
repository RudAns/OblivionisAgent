// 实测：交互式 claude 开 tap 语音听写后，往 PTY 发 pushToTalk 键(默认空格)能否开始/停止录音。
// 用法：cargo run --example pty_voice -- <cwd> <settings.json> [按键时刻秒,...] [总时长秒]
//   例：cargo run --example pty_voice -- D:\proj C:\tmp\voice.json 12,22 40
// 输出：每次按键后 claude 底栏/输入框里和语音相关的文字(REC / listening / dictation / microphone ...)。
// 原始输出存 %TEMP%\pty_voice.out。
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use std::io::{Read, Write};
use std::time::{Duration, Instant};

fn strip_ansi(s: &str) -> String {
    let mut out = String::new();
    let mut it = s.chars().peekable();
    while let Some(c) = it.next() {
        if c == '\x1b' {
            match it.peek() {
                Some('[') => {
                    it.next();
                    // CSI：参数直到 0x40-0x7e。光标右移 ESC[nC 当作空格，免得单词粘连
                    let mut p = String::new();
                    while let Some(&d) = it.peek() {
                        it.next();
                        if ('@'..='~').contains(&d) {
                            if d == 'C' {
                                out.push(' ');
                            }
                            break;
                        }
                        p.push(d);
                    }
                }
                Some(']') | Some('P') | Some('_') => {
                    while let Some(d) = it.next() {
                        if d == '\x07' || (d == '\x1b' && it.peek() == Some(&'\\')) {
                            break;
                        }
                    }
                }
                _ => {
                    it.next();
                }
            }
        } else if c == '\r' || c == '\n' {
            out.push('\n');
        } else {
            out.push(c);
        }
    }
    out
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let cwd = &args[1];
    let settings = &args[2];
    // "none" = 不按键；PROBE_SAY=文字 → 第 12 秒打进输入框并回车(测回复语言)
    let taps: Vec<f64> = args
        .get(3)
        .map(|s| s.split(',').filter_map(|x| x.trim().parse().ok()).collect())
        .unwrap_or_else(|| vec![12.0, 22.0]);
    let total: u64 = args.get(4).and_then(|s| s.parse().ok()).unwrap_or(40);

    let sys = native_pty_system();
    let pair = sys.openpty(PtySize { rows: 40, cols: 120, pixel_width: 0, pixel_height: 0 }).expect("openpty");
    let mut cmd = CommandBuilder::new(std::env::var("ComSpec").unwrap_or("cmd.exe".into()));
    // PROBE_MODEL=default → 用账号默认模型；否则 haiku(省钱)
    let model = std::env::var("PROBE_MODEL").unwrap_or_else(|_| "haiku".into());
    cmd.args(["/c", "claude", "--settings", settings]);
    if model != "default" {
        cmd.args(["--model", &model]);
    }
    // PROBE_APPEND=整段系统提示(单个参数，原样经 cmd /c 传，验证引号/中文/括号)
    if let Ok(ap) = std::env::var("PROBE_APPEND") {
        cmd.args(["--append-system-prompt", &ap]);
    }
    // 额外 claude 参数(空格分隔)，如 PROBE_ARGS="--debug-file C:\tmp\voice.log"
    if let Ok(extra) = std::env::var("PROBE_ARGS") {
        cmd.args(extra.split_whitespace());
    }
    for (k, v) in std::env::vars() {
        cmd.env(k, v);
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
    let t0 = Instant::now();
    let mut scanned = 0usize;
    let mut trusted = false;
    let mut next_tap = 0usize;
    let mut marks: Vec<(f64, usize)> = Vec::new(); // (按键时刻, 当时输出长度)
    let say = std::env::var("PROBE_SAY").ok();
    let mut said_at: Option<usize> = None;
    while t0.elapsed() < Duration::from_secs(total) {
        if let (Some(text), None) = (&say, said_at) {
            if t0.elapsed().as_secs_f64() >= 12.0 {
                // 用 bracketed paste 发(和 App 粘贴一致)，再单独回车提交
                let _ = writer.write_all(format!("\x1b[200~{text}\x1b[201~").as_bytes());
                let _ = writer.flush();
                std::thread::sleep(Duration::from_millis(400));
                let _ = writer.write_all(b"\r");
                said_at = Some(out.len());
                println!("[{:.1}s] said: {text}", t0.elapsed().as_secs_f64());
            }
        }
        if next_tap < taps.len() && t0.elapsed().as_secs_f64() >= taps[next_tap] {
            let _ = writer.write_all(b" ");
            let _ = writer.flush();
            marks.push((taps[next_tap], out.len()));
            println!("[{:.1}s] sent tap #{}", t0.elapsed().as_secs_f64(), next_tap + 1);
            next_tap += 1;
        }
        if let Ok(b) = rx.recv_timeout(Duration::from_millis(100)) {
            out.extend(b);
            let s = String::from_utf8_lossy(&out).to_string();
            let fresh = &s[scanned.min(s.len())..];
            let replies: [(&str, &str); 5] = [
                ("\x1b[>0q", "\x1bP>|xterm.js(6.1.0)\x1b\\"),
                ("\x1b[c", "\x1b[?62;4;22c"),
                ("\x1b[16t", "\x1b[6;20;9t"),
                ("\x1b[14t", "\x1b[4;800;1080t"),
                ("\x1b[6n", "\x1b[1;1R"),
            ];
            for (q, r) in replies {
                if fresh.contains(q) {
                    let _ = writer.write_all(r.as_bytes());
                }
            }
            for m in ["2026", "2027", "2031", "1004", "2004"] {
                if fresh.contains(&format!("\x1b[?{m}$p")) {
                    let _ = writer.write_all(format!("\x1b[?{m};2$y").as_bytes());
                }
            }
            scanned = s.len();
            if !trusted && s.contains("safety") {
                trusted = true;
                std::thread::sleep(Duration::from_millis(400));
                let _ = writer.write_all(b"\x1b[B");
                std::thread::sleep(Duration::from_millis(300));
                let _ = writer.write_all(b"\r");
            }
        }
    }
    let _ = child.kill();
    std::fs::write(std::env::temp_dir().join("pty_voice.out"), &out).ok();
    if let Some(at) = said_at {
        // 回复里的 CJK 汉字 / 韩文音节各有多少 → 判定回复语言
        let reply = strip_ansi(&String::from_utf8_lossy(&out[at..]));
        let han = reply.chars().filter(|c| ('\u{4e00}'..='\u{9fff}').contains(c)).count();
        let hangul = reply.chars().filter(|c| ('\u{ac00}'..='\u{d7a3}').contains(c)).count();
        println!("reply chars: han={han} hangul={hangul}");
        let lines: Vec<String> = reply
            .lines()
            .map(|l| l.split_whitespace().collect::<Vec<_>>().join(" "))
            .filter(|l| l.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c) || ('\u{ac00}'..='\u{d7a3}').contains(&c)))
            .collect();
        let mut seen: Vec<&String> = Vec::new();
        for l in &lines {
            if !seen.contains(&l) {
                seen.push(l);
            }
        }
        for l in seen.iter().rev().take(6).rev() {
            println!("   | {}", l.chars().take(140).collect::<String>());
        }
    }
    let keys = [
        "REC", "rec", "listen", "dictat", "Dictat", "voice", "Voice", "microphone", "Microphone", "audio", "speech",
        "tap to", "hold", "No ", "error", "Error",
    ];
    let mut bounds: Vec<usize> = marks.iter().map(|m| m.1).collect();
    bounds.insert(0, 0);
    bounds.push(out.len());
    for w in 0..bounds.len() - 1 {
        let seg = String::from_utf8_lossy(&out[bounds[w]..bounds[w + 1]]).to_string();
        let text = strip_ansi(&seg);
        let mut seen: Vec<String> = Vec::new();
        for line in text.lines() {
            let l = line.split_whitespace().collect::<Vec<_>>().join(" ");
            if !l.is_empty() && keys.iter().any(|k| l.contains(k)) && !seen.contains(&l) {
                seen.push(l);
            }
        }
        let title = if w == 0 { "before first tap".to_string() } else { format!("after tap #{} ({}s)", w, marks[w - 1].0) };
        println!("== {title}");
        for l in seen.iter().take(12) {
            println!("   {}", l.chars().take(160).collect::<String>());
        }
    }
}
