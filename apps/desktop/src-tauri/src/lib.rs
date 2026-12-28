// OblivionisAgent 桌面外壳。
//
// 职责：
//  1) 启动时自动拉起 Bridge sidecar（随应用分发的 oblivionis-bridge.exe），前端经 ws://127.0.0.1:8920 通信。
//     开发时设 OBLIVIONIS_NO_SIDECAR=1 可禁用，改为手动 `pnpm bridge`。
//  2) 提供原生交互式终端(PTY)：用 portable-pty 起一个交互式 `claude`，前端 xterm.js 观看/输入。
//     （这条不依赖任何 Node 原生模块，打包后即可用。）

mod files;

use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use portable_pty::{native_pty_system, Child, CommandBuilder, PtySize};
use tauri::{Emitter, Manager};
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

#[derive(Default)]
struct BridgeProc(Mutex<Option<CommandChild>>);

/// 发给某个 PTY 专属写线程的指令。写/改尺寸都走它：ConPTY 在 conhost 忙(比如 claude 整屏重绘)时
/// WriteFile / ResizePseudoConsole 会阻塞——以前直接在同步命令里做，而同步命令跑在主线程 → 整个 App 卡死。
/// 现在命令只往 channel 里丢一条就返回，阻塞只发生在该 PTY 自己的线程里；单线程串行也保证按键顺序。
enum PtyCmd {
    Write(String),
    Resize(u16, u16),
}

struct PtySession {
    tx: std::sync::mpsc::Sender<PtyCmd>,
    child: Box<dyn Child + Send + Sync>,
}

#[derive(Default)]
struct PtyState {
    map: Mutex<HashMap<String, PtySession>>,
    counter: AtomicU64,
}

#[derive(Clone, serde::Serialize)]
struct PtyData {
    id: String,
    data: String,
}

#[derive(Clone, serde::Serialize)]
struct PtyExit {
    id: String,
}

/// 会话是否已存在（决定 --resume 还是 --session-id）。
/// 关键：claude 对"已存在的 id"用 --session-id 会报错，所以只要会话在**任何**项目目录里存在，就必须 --resume。
/// 先按 cwd 编码精确查(去掉结尾的 / \ 再编码)，再兜底跨所有项目目录搜该 id（防 cwd 大小写/结尾分隔符差异）。
fn session_exists(cwd: &str, sid: &str) -> bool {
    if sid.is_empty() {
        return false;
    }
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_default();
    if home.is_empty() {
        return false;
    }
    let projects = std::path::Path::new(&home).join(".claude").join("projects");
    let file = format!("{sid}.jsonl");

    if !cwd.is_empty() {
        let trimmed = cwd.trim_end_matches(['/', '\\']);
        let enc: String = trimmed
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
            .collect();
        if projects.join(&enc).join(&file).exists() {
            return true;
        }
    }
    if let Ok(rd) = std::fs::read_dir(&projects) {
        for e in rd.flatten() {
            if e.path().join(&file).exists() {
                return true;
            }
        }
    }
    false
}

/// 读文件的一段字节窗口(从 start 起、最多 max 字节)，按 UTF-8 lossy 转字符串。
/// transcript 只追加：取末尾窗口就能拿到最后一回合，不必把几十 MB 整个读进内存。
fn read_window(path: &std::path::Path, start: u64, max: u64) -> String {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = match std::fs::File::open(path) {
        Ok(f) => f,
        Err(_) => return String::new(),
    };
    if start > 0 && f.seek(SeekFrom::Start(start)).is_err() {
        return String::new();
    }
    let mut buf = Vec::new();
    if f.take(max).read_to_end(&mut buf).is_err() {
        return String::new();
    }
    String::from_utf8_lossy(&buf).into_owned()
}

/// 估算某会话当前上下文体量：读它的 transcript 最后一回合的 usage
/// (input + cache_read + cache_creation = 这一轮加载进去的上下文)。纯读文件、不调模型、不耗 token。
/// `since_mtime`：前端上次拿到的文件修改时间(ms)。一致就直接返回 {unchanged:true} 不读文件——
/// 空闲轮询只花一次 stat(几微秒)，几十 MB 的 transcript 只在真的变了(完成一回合 / /compact)时才读。
fn context_estimate_blocking(
    cwd: String,
    session_id: String,
    since_mtime: Option<u64>,
) -> Result<serde_json::Value, String> {
    let none =
        serde_json::json!({ "ctxTokens": 0, "outTokens": 0, "model": serde_json::Value::Null, "baseTokens": 0, "mtime": 0 });
    if session_id.is_empty() {
        return Ok(none);
    }
    let home = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).unwrap_or_default();
    if home.is_empty() {
        return Ok(none);
    }
    let projects = std::path::Path::new(&home).join(".claude").join("projects");
    let file = format!("{session_id}.jsonl");
    // 先按 cwd 编码(非字母数字→'-')定位；没有再扫所有 project 目录(同 session_exists 思路)
    let enc: String = cwd
        .trim_end_matches(['/', '\\'])
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let mut path = projects.join(&enc).join(&file);
    if !path.exists() {
        path = std::path::PathBuf::new();
        if let Ok(rd) = std::fs::read_dir(&projects) {
            for e in rd.flatten() {
                let p = e.path().join(&file);
                if p.exists() {
                    path = p;
                    break;
                }
            }
        }
    }
    if path.as_os_str().is_empty() || !path.exists() {
        return Ok(none);
    }
    // 取文件修改时间(ms)；和前端上次拿到的一致 → 没变 → 连读都不读，直接返回
    let mtime = std::fs::metadata(&path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    if let Some(since) = since_mtime {
        if since != 0 && since == mtime {
            return Ok(serde_json::json!({ "unchanged": true, "mtime": mtime }));
        }
    }
    // 小工具：从一行 JSON 里取 message.usage 的上下文体量(input+cache_read+cache_creation)
    let usage_tokens = |line: &str| -> Option<(u64, u64, String)> {
        let v = serde_json::from_str::<serde_json::Value>(line).ok()?;
        let u = v.get("message").and_then(|m| m.get("usage"))?;
        let g = |k: &str| u.get(k).and_then(|x| x.as_u64()).unwrap_or(0);
        let ctx = g("input_tokens") + g("cache_read_input_tokens") + g("cache_creation_input_tokens");
        let out = g("output_tokens");
        let model = v
            .get("message")
            .and_then(|m| m.get("model"))
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        Some((ctx, out, model))
    };
    // 从一段文本里从后往前找最后一条带 usage 的(assistant 回合)
    let find_last = |text: &str| -> Option<(u64, u64, String)> {
        for line in text.lines().rev() {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            if let Some(t) = usage_tokens(line) {
                return Some(t);
            }
        }
        None
    };
    // 当前上下文=最后一回合：只读末尾窗口(512KB)，几十 MB 的 transcript 不整读、不进内存。
    // 极端情况(最后一行比窗口还大)才退回整读兜底。
    const WIN_TAIL: u64 = 512 * 1024;
    const WIN_HEAD: u64 = 256 * 1024;
    let flen = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    let tail = read_window(&path, flen.saturating_sub(WIN_TAIL), WIN_TAIL);
    let (ctx_tokens, out_tokens, model) = match find_last(&tail) {
        Some(t) => t,
        None => find_last(&std::fs::read_to_string(&path).unwrap_or_default()).unwrap_or((0, 0, String::new())),
    };
    if ctx_tokens == 0 {
        // 文件存在但还没有带 usage 的回合：回传真实 mtime，避免下次轮询又白读一遍
        return Ok(
            serde_json::json!({ "ctxTokens": 0, "outTokens": 0, "model": serde_json::Value::Null, "baseTokens": 0, "mtime": mtime }),
        );
    }
    // 基线开销=首条带 usage 的回合(系统提示+工具+记忆+技能+首条消息)，只读开头窗口(256KB)即可，
    // 首回合永远在文件最前面。用来把当前上下文粗分成「固定开销」vs「对话消息」，/compact 后首行不变故稳定。
    let head = read_window(&path, 0, WIN_HEAD);
    let mut base_tokens = 0u64;
    for line in head.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if let Some((c, _, _)) = usage_tokens(line) {
            base_tokens = c;
            break;
        }
    }
    Ok(serde_json::json!({ "ctxTokens": ctx_tokens, "outTokens": out_tokens, "model": model, "baseTokens": base_tokens, "mtime": mtime }))
}

/// 拆 SKILL.md 的 frontmatter：带 `description:` → (Some(desc), body)；否则 (None, 全文)。
/// 和 bridge 的 parseSkillFile 一致——决定走渐进式(只给指针)还是全文。
fn parse_skill_file(text: &str) -> (Option<String>, String) {
    let t = text.strip_prefix('\u{feff}').unwrap_or(text);
    let after = t.strip_prefix("---\n").or_else(|| t.strip_prefix("---\r\n"));
    if let Some(rest) = after {
        if let Some(end) = rest.find("\n---") {
            let fm = &rest[..end];
            let body = rest[end + 4..].trim_start_matches(['\r', '\n']).to_string();
            let desc = fm
                .lines()
                .find_map(|l| {
                    l.trim()
                        .strip_prefix("description:")
                        .map(|v| v.trim().trim_matches(|c| c == '"' || c == '\'').trim().to_string())
                })
                .filter(|s| !s.is_empty());
            return (desc, body);
        }
    }
    (None, t.to_string())
}

/// 解析连在某会话「技能口(fork handle)」上的技能，拼成**单行** --append-system-prompt 文本给终端用。
/// 终端(base)默认不注入人格/护栏，但用户要求技能在终端也生效——只技能、不碰人格。单行是因为
/// Windows 下终端经 `cmd /c claude` 起，换行会截断命令行；把渐进式指针/正文里的换行压成空格。
fn resolve_terminal_skills(sid: &str) -> Option<String> {
    if sid.is_empty() {
        return None;
    }
    let home = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).unwrap_or_default();
    if home.is_empty() {
        return None;
    }
    let base = std::path::Path::new(&home).join(".oblivionis");
    let raw = std::fs::read_to_string(base.join("config.json")).ok()?;
    let cfg: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let graph = cfg.get("graph")?;
    let nodes = graph.get("nodes")?.as_array()?;
    let node = nodes.iter().find(|n| {
        n.get("kind").and_then(|x| x.as_str()) == Some("claude-session") && {
            let d = n.get("data");
            d.and_then(|d| d.get("baseSessionId")).and_then(|x| x.as_str()) == Some(sid)
                || d.and_then(|d| d.get("sessionId")).and_then(|x| x.as_str()) == Some(sid)
        }
    })?;
    let node_id = node.get("id").and_then(|x| x.as_str())?;
    let skills_dir = base.join("skills");
    let empty: Vec<serde_json::Value> = Vec::new();
    let edges = graph.get("edges").and_then(|e| e.as_array()).unwrap_or(&empty);
    let clean = |s: &str| s.replace(['\n', '\r'], " ").replace('"', "'");
    let mut frags: Vec<String> = Vec::new();
    for e in edges {
        if e.get("target").and_then(|x| x.as_str()) != Some(node_id) {
            continue;
        }
        if e.get("targetHandle").and_then(|x| x.as_str()).unwrap_or("fork") != "fork" {
            continue;
        }
        let src_id = match e.get("source").and_then(|x| x.as_str()) {
            Some(s) => s,
            None => continue,
        };
        let src = match nodes.iter().find(|n| n.get("id").and_then(|x| x.as_str()) == Some(src_id)) {
            Some(s) => s,
            None => continue,
        };
        if src.get("kind").and_then(|x| x.as_str()) != Some("skill") {
            continue;
        }
        let label = src.get("label").and_then(|x| x.as_str()).map(|s| s.trim()).filter(|s| !s.is_empty()).unwrap_or("技能");
        let safe: String = src_id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '_' }).collect();
        let p = skills_dir.join(format!("{safe}.md"));
        let text = match std::fs::read_to_string(&p) {
            Ok(t) => t,
            Err(_) => continue,
        };
        let (desc, body) = parse_skill_file(&text);
        if let Some(d) = desc {
            frags.push(format!(
                "技能「{}」：{}（命中时先用 Read 读取 {} 取完整规范再做）",
                clean(label),
                clean(&d),
                p.to_string_lossy()
            ));
        } else {
            let b = clean(body.trim());
            if !b.is_empty() {
                frags.push(format!("技能「{}」：{}", clean(label), b));
            }
        }
    }
    if frags.is_empty() {
        None
    } else {
        Some(format!("【本会话连了以下技能，命中相应场景时遵循】 {}", frags.join("  ｜  ")))
    }
}

/// 语音热键：给这个终端的 claude 打开 tap 模式听写(按一下开始、再按一下停止并发送)。
/// claude 的听写语言跟 `language` 设置共用，且**不支持中文**(官方支持 20 种，含韩/日/英)；
/// 用 `--settings <文件>` 只作用于本进程，不改用户全局 ~/.claude/settings.json。
/// `language` 同时决定回复语言 → 另追加一句系统提示把回复拉回中文(实测默认模型能压住，haiku 压不住)。
/// 返回 (settings 文件路径, 追加的系统提示)。lang 非法/写文件失败 → None(终端照常起，只是没有语音)。
fn voice_launch(lang: &str) -> Option<(String, String)> {
    let lang = lang.trim().to_ascii_lowercase();
    if lang.is_empty() || lang.len() > 24 || !lang.chars().all(|c| c.is_ascii_lowercase() || c == '-') {
        return None;
    }
    let home = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).ok()?;
    let dir = std::path::Path::new(&home).join(".oblivionis");
    std::fs::create_dir_all(&dir).ok()?;
    let path = dir.join(format!("voice-settings-{lang}.json"));
    let body = serde_json::json!({ "language": lang, "voice": { "enabled": true, "mode": "tap" } });
    std::fs::write(&path, body.to_string()).ok()?;
    let prompt = format!(
        "IMPORTANT: The user dictates by voice in {lang} only because Chinese dictation is unavailable. \
Ignore the response-language setting and ALWAYS reply in Simplified Chinese (简体中文), even when the user's message is in {lang}, \
unless the user explicitly asks for another language."
    );
    Some((path.to_string_lossy().into_owned(), prompt))
}

#[allow(clippy::too_many_arguments)]
fn pty_open_blocking(
    app: tauri::AppHandle,
    cwd: String,
    bin: String,
    sid: String,
    fork_from: Option<String>,
    cols: u16,
    rows: u16,
    voice_lang: Option<String>,
) -> Result<String, String> {
    let state = app.state::<PtyState>();
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| e.to_string())?;

    // 会话续接：节点有 sessionId 且其 transcript 已存在 -> --resume；否则 --session-id 用同一 id 新建。
    // 这样「终端」与「飞书/测试框」驱动的是同一条会话，终端里能看到该节点的历史并接着聊。
    let resumed = !sid.is_empty() && session_exists(&cwd, &sid);
    // 「⑂ Fork 会话」分出的节点：自己的会话还没落盘、来源会话在 → 从来源 fork 出指定 id 的新会话
    // (claude 支持 --resume X --fork-session --session-id Y，实测 Y 带上 X 的完整上下文、X 不变)
    let fork_src = fork_from
        .filter(|f| !f.is_empty() && *f != sid)
        .filter(|f| !resumed && !sid.is_empty() && session_exists(&cwd, f));
    let mut claude_args: Vec<String> = Vec::new();
    if let Some(src) = fork_src {
        claude_args.extend(["--resume".to_string(), src, "--fork-session".to_string()]);
        claude_args.extend(["--session-id".to_string(), sid.clone()]);
    } else if !sid.is_empty() {
        claude_args.push(if resumed { "--resume".to_string() } else { "--session-id".to_string() });
        claude_args.push(sid.clone());
    }
    // 终端(base)也吃连在本会话「技能口」上的技能(渐进式指针，单行)——让你在终端里也按技能做事。
    // 只技能、不碰人格/护栏(终端保持干净的原则只对人格/护栏)。
    let voice = voice_lang.as_deref().and_then(voice_launch);
    let mut append_parts: Vec<String> = Vec::new();
    if let Some(append) = resolve_terminal_skills(&sid) {
        append_parts.push(append);
    }
    if let Some((settings, prompt)) = voice {
        claude_args.push("--settings".to_string());
        claude_args.push(settings);
        append_parts.push(prompt);
    }
    if !append_parts.is_empty() {
        claude_args.push("--append-system-prompt".to_string());
        claude_args.push(append_parts.join("  ｜  "));
    }

    // Windows 上 claude 多为 .cmd，用 cmd.exe(完整路径) /c 包一层最稳；posix 直接起。
    let mut cmd = if cfg!(windows) {
        let comspec = std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".to_string());
        let mut c = CommandBuilder::new(comspec);
        c.arg("/c");
        c.arg(&bin);
        for a in &claude_args {
            c.arg(a);
        }
        c
    } else {
        let mut c = CommandBuilder::new(&bin);
        for a in &claude_args {
            c.arg(a);
        }
        c
    };
    // 显式继承当前进程环境，确保子进程能通过 PATH 找到 claude/cmd
    for (k, v) in std::env::vars() {
        cmd.env(k, v);
    }
    if !cwd.is_empty() {
        cmd.cwd(&cwd);
    }

    let child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    drop(pair.slave);

    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;

    let id = format!("pty-{}", state.counter.fetch_add(1, Ordering::SeqCst));
    let (tx, rx) = std::sync::mpsc::channel::<PtyCmd>();
    state.map.lock().unwrap().insert(id.clone(), PtySession { tx, child });

    // 写线程：独占 master/writer。pty_close 移除会话(drop sender)后 recv 出错 → 线程退出、释放 ConPTY 句柄。
    let master = pair.master;
    let mut writer = writer;
    let id_w = id.clone();
    std::thread::spawn(move || {
        while let Ok(cmd) = rx.recv() {
            let t0 = std::time::Instant::now();
            let what = match cmd {
                PtyCmd::Write(data) => {
                    let _ = writer.write_all(data.as_bytes());
                    let _ = writer.flush();
                    "pty_write"
                }
                PtyCmd::Resize(cols, rows) => {
                    let _ = master.resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 });
                    "pty_resize"
                }
            };
            log_slow(&format!("{what}[{id_w}] (PTY 写线程，不卡界面)"), t0.elapsed().as_millis());
        }
    });

    // 读线程只管读 + UTF-8 拼接，解码好的文本交给发送线程；发送线程把突发输出合并成大块再 emit。
    // 为什么合并：每次 emit 都要在主线程往 WebView2 注入一段脚本。claude 整屏重绘 / --resume 回放
    // 一次吐几 MB，按 4KB 一块就是上千次 emit，主线程和渲染进程一起被淹 → 卡顿。
    let (dtx, drx) = std::sync::mpsc::channel::<String>();
    let app2 = app.clone();
    let id2 = id.clone();
    std::thread::spawn(move || {
        const MAX_BATCH: usize = 256 * 1024;
        const WINDOW: std::time::Duration = std::time::Duration::from_millis(8);
        while let Ok(first) = drx.recv() {
            let mut batch = first;
            let deadline = std::time::Instant::now() + WINDOW;
            while batch.len() < MAX_BATCH {
                let left = deadline.saturating_duration_since(std::time::Instant::now());
                match drx.recv_timeout(left) {
                    Ok(more) => batch.push_str(&more),
                    Err(_) => break, // 攒满 8ms，或读线程已结束
                }
            }
            let _ = app2.emit("pty-data", PtyData { id: id2.clone(), data: batch });
        }
        // 读线程结束(dtx 被 drop)且剩余数据都已发出后才报退出，保证顺序
        let _ = app2.emit("pty-exit", PtyExit { id: id2.clone() });
    });
    std::thread::spawn(move || {
        let mut buf = [0u8; 16384];
        // ⚠️ 不能逐块 from_utf8_lossy：多字节 UTF-8(中文3字节/─线3字节)跨块被切断会变 U+FFFD，
        // 字形是菱形——曾被当成"乱码◇"追了很久。残缺尾字节留到下一块拼上再解码。
        let mut pending: Vec<u8> = Vec::new();
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    pending.extend_from_slice(&buf[..n]);
                    let mut out = String::new();
                    loop {
                        match std::str::from_utf8(&pending) {
                            Ok(s) => {
                                out.push_str(s);
                                pending.clear();
                                break;
                            }
                            Err(e) => {
                                let valid = e.valid_up_to();
                                out.push_str(std::str::from_utf8(&pending[..valid]).unwrap());
                                match e.error_len() {
                                    // 尾部字节不完整：保留，等下一块补齐
                                    None => {
                                        pending.drain(..valid);
                                        break;
                                    }
                                    // 真·非法字节：吐替换符并跳过，继续解码剩余
                                    Some(len) => {
                                        out.push('\u{FFFD}');
                                        pending.drain(..valid + len);
                                    }
                                }
                            }
                        }
                    }
                    if !out.is_empty() && dtx.send(out).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });

    Ok(id)
}

/// 只把按键丢进该 PTY 的写线程队列，立即返回——绝不在主线程上做可能阻塞的 WriteFile。
#[tauri::command]
fn pty_write(state: tauri::State<PtyState>, id: String, data: String) -> Result<(), String> {
    let map = state.map.lock().unwrap();
    let s = map.get(&id).ok_or("pty 不存在")?;
    s.tx.send(PtyCmd::Write(data)).map_err(|e| e.to_string())
}

/// 同上：ResizePseudoConsole 在 conhost 忙时会阻塞，放到写线程里做。
#[tauri::command]
fn pty_resize(state: tauri::State<PtyState>, id: String, cols: u16, rows: u16) -> Result<(), String> {
    let map = state.map.lock().unwrap();
    if let Some(s) = map.get(&id) {
        s.tx.send(PtyCmd::Resize(cols, rows)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn pty_close(state: tauri::State<PtyState>, id: String) -> Result<(), String> {
    if let Some(mut s) = state.map.lock().unwrap().remove(&id) {
        let _ = s.child.kill();
    }
    Ok(())
}

/// 把粘贴的图片(base64)落成临时文件，返回绝对路径。前端再把路径插入 claude 输入框，claude 用 Read 读图。
fn save_paste_image_blocking(b64: String, ext: String) -> Result<String, String> {
    use base64::{engine::general_purpose, Engine as _};
    let bytes = general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("图片解码失败: {e}"))?;
    let safe_ext: String = ext.chars().filter(|c| c.is_ascii_alphanumeric()).take(5).collect();
    let safe_ext = if safe_ext.is_empty() { "png".to_string() } else { safe_ext };
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let path = std::env::temp_dir().join(format!("oblivionis-paste-{nanos}.{safe_ext}"));
    std::fs::write(&path, &bytes).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().to_string())
}

/// 点击终端里的文件路径时打开它：.md 用 VSCode，.html 等用默认程序(浏览器)。相对路径按会话 cwd(base) 解析。
#[tauri::command]
fn open_path(path: String, base: String) -> Result<(), String> {
    // ⚠️ 安全：以前经 `cmd /c start "" <path>` / `cmd /c code <path>` 打开——Rust 只在含空格/引号时加引号，
    // `&` `|` 原样交给 cmd → 点一个 `https://a/?x=1&calc` 的链接就执行命令；`start` 也会直接运行 exe/bat/UNC。
    // 而链接来自终端输出 / 文档查看器里的 md(可能是访客让机器人写进 cwd 的)。现在：不经 cmd，
    // 网址只放行 http(s)，本地文件只放行白名单扩展名，交给 explorer(=ShellExecute 默认关联)打开。
    let trimmed = path.trim();
    let lower_raw = trimmed.to_lowercase();
    if lower_raw.starts_with("http://") || lower_raw.starts_with("https://") {
        if trimmed.chars().any(|c| c.is_control() || c == '"') {
            return Err("链接含非法字符".into());
        }
        std::process::Command::new("explorer.exe")
            .arg(trimmed)
            .spawn()
            .map_err(|e| e.to_string())?;
        return Ok(());
    }
    if lower_raw.contains("://") || trimmed.starts_with("\\\\") || trimmed.starts_with("//") {
        return Err("只支持打开 http(s) 链接和本机文件".into());
    }
    let full = files::resolve(trimmed, &base);
    let full_str = full.to_string_lossy().to_string();
    if full_str.starts_with("\\\\") {
        return Err("不支持网络路径".into());
    }
    if full.is_dir() {
        return files::explorer_open(&full); // 目录 → 资源管理器
    }
    let ext = full.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    const VIEWABLE: &[&str] = &[
        "html", "htm", "txt", "log", "json", "csv", "pdf", "png", "jpg", "jpeg", "gif", "webp", "bmp", "svg",
    ];
    if ext == "md" || ext == "markdown" {
        // VSCode：直接起 Code.exe(从 PATH 里的 bin\code.cmd 反推)，不经 cmd；找不到就用系统默认程序
        if let Some(code) = find_vscode_exe() {
            std::process::Command::new(code)
                .arg(&full)
                .spawn()
                .map_err(|e| format!("用 VSCode 打开失败: {e}"))?;
            return Ok(());
        }
    } else if !VIEWABLE.contains(&ext.as_str()) {
        return Err(format!("出于安全考虑不直接打开 .{ext} 文件"));
    }
    if !full.is_file() {
        return Err("文件不存在".into());
    }
    files::explorer_open(&full)
}

/// 在资源管理器里选中文件(终端图片预览的右键菜单)。
#[tauri::command]
fn reveal_path(path: String, base: String) -> Result<(), String> {
    let full = files::resolve(&path, &base);
    if full.to_string_lossy().starts_with("\\\\") {
        return Err("不支持网络路径".into());
    }
    if !full.is_file() {
        return Err("文件不存在".into());
    }
    files::explorer_reveal(&full)
}

/// 找 VSCode 主程序：PATH 里某个 `...\bin\code.cmd` 的上一级就是 Code.exe。
fn find_vscode_exe() -> Option<std::path::PathBuf> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        if dir.join("code.cmd").is_file() {
            if let Some(parent) = dir.parent() {
                let exe = parent.join("Code.exe");
                if exe.is_file() {
                    return Some(exe);
                }
            }
        }
    }
    None
}

/// 从一行 transcript JSON 里抠出 "timestamp":"..." 的值（不整行 parse，省时）。
fn extract_ts(line: &str) -> Option<String> {
    let i = line.find("\"timestamp\":\"")?;
    let rest = &line[i + 13..];
    let j = rest.find('"')?;
    Some(rest[..j].to_string())
}

/// civil(年,月,日) → 1970-01-01 起的天数（Howard Hinnant）
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = (if y >= 0 { y } else { y - 399 }) / 400;
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}
/// 天数 → (年,月,日)
fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719468;
    let era = (if z >= 0 { z } else { z - 146096 }) / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}
/// UTC 时间戳 "YYYY-MM-DDTHH:MM…" + 时区偏移(分，东为正) → 本地日期 "YYYY-MM-DD"
fn local_date_of(ts: &str, tz_off_min: i64) -> Option<String> {
    let b = ts.as_bytes();
    if b.len() < 16 || b[4] != b'-' || b[7] != b'-' || b[10] != b'T' {
        return None;
    }
    let num = |a: usize, z: usize| ts.get(a..z).and_then(|s| s.parse::<i64>().ok());
    let total = days_from_civil(num(0, 4)?, num(5, 7)?, num(8, 10)?) * 1440 + num(11, 13)? * 60 + num(14, 16)? + tz_off_min;
    let (ly, lm, ld) = civil_from_days(total.div_euclid(1440));
    Some(format!("{ly:04}-{lm:02}-{ld:02}"))
}

/// 单个 transcript 的活动计数(增量缓存用)。upto = 已计入的字节位置(总落在行尾之后)。
#[derive(Clone, Default, serde::Serialize, serde::Deserialize)]
struct FileScan {
    len: u64,
    upto: u64,
    days: std::collections::HashMap<String, (u64, u64)>, // date → (messages, tools)
    msg_days: std::collections::HashSet<String>,         // 有消息的日期(算会话数)
}

/// 持久化的活动缓存：key = "截至日|时区"，变了整体作废。
#[derive(Default, serde::Serialize, serde::Deserialize)]
struct ActivityCache {
    key: String,
    files: std::collections::HashMap<String, FileScan>, // transcript 绝对路径 → 计数
}

fn activity_cache_path(home: &std::path::Path) -> std::path::PathBuf {
    home.join(".oblivionis").join("activity-cache.json")
}

fn byte_before_is_newline(path: &std::path::Path, pos: u64) -> bool {
    use std::io::{Read, Seek, SeekFrom};
    if pos == 0 {
        return true;
    }
    let mut b = [0u8; 1];
    std::fs::File::open(path)
        .and_then(|mut f| {
            f.seek(SeekFrom::Start(pos - 1))?;
            f.read_exact(&mut b)
        })
        .map(|_| b[0] == b'\n')
        .unwrap_or(false)
}

/// 从 start 起**流式逐行**读到文件末尾，把完整行计入 acc(不把整个文件读进内存——单个 transcript 可达上百 MB)。
/// skip_first=起点可能在行中间，丢首行。末尾没写完的半行不计、不前进，留到下次。
fn count_from(
    path: &std::path::Path,
    start: u64,
    flen: u64,
    skip_first: bool,
    last_computed: &str,
    tz_off_min: i64,
    acc: &mut FileScan,
) {
    use std::io::{BufRead, BufReader, Seek, SeekFrom};
    let mut f = match std::fs::File::open(path) {
        Ok(f) => f,
        Err(_) => return, // 不更新 len → 下次重试
    };
    if f.seek(SeekFrom::Start(start)).is_err() {
        return;
    }
    let mut r = BufReader::with_capacity(1 << 20, f);
    let mut pos = start;
    let mut line: Vec<u8> = Vec::with_capacity(64 * 1024);
    let mut first = true;
    loop {
        line.clear();
        let n = match r.read_until(b'\n', &mut line) {
            Ok(n) => n,
            Err(_) => break,
        };
        if n == 0 || line.last() != Some(&b'\n') {
            break; // EOF，或最后一行还没写完
        }
        pos += n as u64;
        if std::mem::take(&mut first) && skip_first {
            continue;
        }
        let text = String::from_utf8_lossy(&line);
        let is_msg = text.contains("\"type\":\"assistant\"") || text.contains("\"type\":\"user\"");
        let is_tool = text.contains("\"type\":\"tool_use\"");
        if !is_msg && !is_tool {
            continue;
        }
        let date = match extract_ts(&text).and_then(|ts| local_date_of(&ts, tz_off_min)) {
            Some(d) => d,
            None => continue,
        };
        if date.as_str() <= last_computed {
            continue; // 已在 stats-cache 里
        }
        let e = acc.days.entry(date.clone()).or_insert((0, 0));
        if is_msg {
            e.0 += 1;
            acc.msg_days.insert(date);
        }
        if is_tool {
            e.1 += 1;
        }
    }
    acc.len = flen.max(pos);
    acc.upto = pos;
}

/// 扫各 project 目录下「最近 ~45 天改过」的 transcript，把「缓存截至日(last_computed)之后」每条消息
/// 按它**自己的本地日期**计入对应天——这样被 resume 的老会话在某天的活动也算到那天(而非会话起始日)。
///
/// 为什么要整文件统计 + 持久化增量缓存：Claude 的 stats-cache.json 已停更(停在 lastComputedDate)，日历/近 7 天
/// 全靠这里。以前只读每个文件末尾 8MB——跨多天的大会话(1M 上下文动辄上百 MB)前几天的活动被截掉，
/// 过去几天严重偏低、今天显得一枝独秀。现在每个文件只在第一次完整流式读一遍，结果落盘
/// `~/.oblivionis/activity-cache.json`；之后文件没变就复用、变长只读新增部分(实测增量 ~ms 级)。
/// 返回 [{date, messageCount, sessionCount, toolCallCount}]，date 均 > last_computed。60s TTL 结果缓存。
fn scan_recent_sessions(home: &std::path::Path, last_computed: &str, tz_off_min: i64) -> serde_json::Value {
    use std::collections::{HashMap, HashSet};
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, SystemTime};
    static CACHE: OnceLock<Mutex<Option<(SystemTime, serde_json::Value)>>> = OnceLock::new();
    let cell = CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(g) = cell.lock() {
        if let Some((t, v)) = g.as_ref() {
            if t.elapsed().map(|d| d < Duration::from_secs(60)).unwrap_or(false) {
                return v.clone();
            }
        }
    }
    // 每文件增量计数缓存：首次从磁盘载入；截至日/时区变了整体作废。整次扫描持锁 = 并发请求串行，无死锁。
    static FILES: OnceLock<Mutex<ActivityCache>> = OnceLock::new();
    let files_cell = FILES.get_or_init(|| {
        let loaded = std::fs::read_to_string(activity_cache_path(home))
            .ok()
            .and_then(|s| serde_json::from_str::<ActivityCache>(&s).ok())
            .unwrap_or_default();
        Mutex::new(loaded)
    });
    let mut cache = files_cell.lock().unwrap_or_else(|p| p.into_inner());
    let key = format!("{last_computed}|{tz_off_min}");
    if cache.key != key {
        cache.key = key;
        cache.files.clear();
    }

    let projects = home.join(".claude").join("projects");
    let cutoff = SystemTime::now().checked_sub(Duration::from_secs(45 * 24 * 3600));
    let mut days: HashMap<String, (u64, u64)> = HashMap::new(); // date → (messages, tools)
    let mut day_files: HashSet<(String, String)> = HashSet::new(); // (date,file) 去重算会话数
    let mut seen: HashSet<String> = HashSet::new();
    let mut dirty = false;
    if let Ok(rd) = std::fs::read_dir(&projects) {
        for proj in rd.flatten() {
            let ppath = proj.path();
            if !ppath.is_dir() {
                continue;
            }
            let files = match std::fs::read_dir(&ppath) {
                Ok(f) => f,
                Err(_) => continue,
            };
            for fe in files.flatten() {
                let fp = fe.path();
                if fp.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                    continue;
                }
                let flen = match fp.metadata() {
                    Ok(m) => {
                        if let (Some(cut), Ok(mt)) = (cutoff, m.modified()) {
                            if mt < cut {
                                continue; // mtime 太老 → 不读
                            }
                        }
                        m.len()
                    }
                    Err(_) => continue,
                };
                let fkey = fp.to_string_lossy().to_string();
                let fid = fp.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
                seen.insert(fkey.clone());
                let scan = match cache.files.get(&fkey) {
                    Some(c) if c.len == flen => c.clone(),
                    Some(c) if flen > c.len => {
                        // 只是变长了(append-only)：只读新增部分。正常 upto 在行尾之后；
                        // 文件若被原地重写过(如 fork 脱敏)，起点可能落在行中间 → 丢首行
                        let mut next = c.clone();
                        let mid_line = !byte_before_is_newline(&fp, c.upto);
                        count_from(&fp, c.upto, flen, mid_line, last_computed, tz_off_min, &mut next);
                        dirty = true;
                        next
                    }
                    _ => {
                        // 新文件 / 变短(被重写)：整文件流式重算
                        let mut fresh = FileScan::default();
                        count_from(&fp, 0, flen, false, last_computed, tz_off_min, &mut fresh);
                        dirty = true;
                        fresh
                    }
                };
                for (date, (m, t)) in &scan.days {
                    let e = days.entry(date.clone()).or_insert((0, 0));
                    e.0 += m;
                    e.1 += t;
                }
                for date in &scan.msg_days {
                    day_files.insert((date.clone(), fid.clone()));
                }
                cache.files.insert(fkey, scan);
            }
        }
    }
    let before = cache.files.len();
    cache.files.retain(|k, _| seen.contains(k)); // 移出 45 天窗口/被删的文件
    if dirty || cache.files.len() != before {
        if let Ok(s) = serde_json::to_string(&*cache) {
            let p = activity_cache_path(home);
            let tmp = p.with_extension("json.tmp");
            if std::fs::write(&tmp, s).is_ok() {
                let _ = std::fs::rename(&tmp, &p);
            }
        }
    }
    drop(cache);
    let mut sess: HashMap<String, u64> = HashMap::new();
    for (date, _) in &day_files {
        *sess.entry(date.clone()).or_insert(0) += 1;
    }
    let mut out: Vec<serde_json::Value> = days
        .into_iter()
        .map(|(date, (messages, tools))| {
            let s = sess.get(&date).copied().unwrap_or(0);
            serde_json::json!({ "date": date, "messageCount": messages, "sessionCount": s, "toolCallCount": tools })
        })
        .collect();
    out.sort_by(|a, b| a["date"].as_str().unwrap_or("").cmp(b["date"].as_str().unwrap_or("")));
    let val = serde_json::Value::Array(out);
    if let Ok(mut g) = cell.lock() {
        *g = Some((SystemTime::now(), val.clone()));
    }
    val
}

/// 读 Claude 自己的活动统计缓存(~/.claude/stats-cache.json)给 GUI 顶部活动小标用。
/// 纯读本地 ~19KB JSON、不耗 token。回传全量日活 + 模型用量 + 最长会话 + 首次会话日，
/// 常用模型/总 token/活跃天/连续天/最活跃日等都在前端算(有 Date)。
/// 注：缓存只到 lastComputedDate，常滞后；`deep=true`(悬停时)才额外扫近期 transcript 补「截至日之后」
/// 那几天的活动(recentSessions)，前端按本地日期合并进 dailyActivity，让昨天/今天的格子也有色。
fn claude_stats_blocking(deep: Option<bool>, tz_off_min: Option<i64>) -> Result<serde_json::Value, String> {
    let empty = serde_json::json!({ "dailyActivity": [], "modelUsage": {}, "totalSessions": 0, "totalMessages": 0, "longestSessionMs": 0, "firstSessionDate": serde_json::Value::Null, "lastComputedDate": serde_json::Value::Null, "recentDays": [] });
    let home = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).unwrap_or_default();
    if home.is_empty() {
        return Ok(empty);
    }
    let path = std::path::Path::new(&home).join(".claude").join("stats-cache.json");
    let raw = match std::fs::read_to_string(&path) {
        Ok(s) => s,
        Err(_) => return Ok(empty),
    };
    let v: serde_json::Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => return Ok(empty),
    };
    // 全量日活(缓存本就按天 bounded，几十~一两百条、几 KB)：前端拿去画本月日历热力图 + 算活跃天/连续天/最活跃日。
    let da = v.get("dailyActivity").and_then(|x| x.as_array()).cloned().unwrap_or_default();
    let longest_ms = v
        .get("longestSession")
        .and_then(|s| s.get("duration"))
        .and_then(|x| x.as_u64())
        .unwrap_or(0);
    let last_computed = v.get("lastComputedDate").and_then(|x| x.as_str()).unwrap_or("");
    let recent = if deep.unwrap_or(false) {
        scan_recent_sessions(std::path::Path::new(&home), last_computed, tz_off_min.unwrap_or(0))
    } else {
        serde_json::Value::Array(vec![])
    };
    Ok(serde_json::json!({
        "dailyActivity": da,
        "modelUsage": v.get("modelUsage").cloned().unwrap_or_else(|| serde_json::json!({})),
        "totalSessions": v.get("totalSessions").and_then(|x| x.as_u64()).unwrap_or(0),
        "totalMessages": v.get("totalMessages").and_then(|x| x.as_u64()).unwrap_or(0),
        "longestSessionMs": longest_ms,
        "firstSessionDate": v.get("firstSessionDate").cloned().unwrap_or(serde_json::Value::Null),
        "lastComputedDate": v.get("lastComputedDate").cloned().unwrap_or(serde_json::Value::Null),
        "recentDays": recent,
    }))
}

/// 取 Claude CLI 版本号："2.1.179 (Claude Code)" → "2.1.179"。
/// 优先读 ~/.claude/.last-update-result.json 的 version_to(原生更新器每次写、便宜)；
/// 没有再 spawn 一次 `claude --version`(结果缓存进 OnceLock，永不重复 spawn)。
fn claude_cli_version(claude_dir: &std::path::Path) -> String {
    if let Ok(s) = std::fs::read_to_string(claude_dir.join(".last-update-result.json")) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&s) {
            if let Some(ver) = v.get("version_to").and_then(|x| x.as_str()) {
                if !ver.is_empty() {
                    return ver.to_string();
                }
            }
        }
    }
    use std::sync::OnceLock;
    static VER: OnceLock<String> = OnceLock::new();
    VER.get_or_init(|| {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let comspec = std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".to_string());
        match std::process::Command::new(&comspec)
            .args(["/c", "claude", "--version"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        {
            Ok(o) => String::from_utf8_lossy(&o.stdout).split_whitespace().next().unwrap_or("").to_string(),
            Err(_) => String::new(),
        }
    })
    .clone()
}

/// 给 GUI 顶部「状态」小标用：Claude CLI 版本 + 登录账号 + 套餐。纯读本地文件(+至多一次缓存的版本探测)、不耗 token。
/// 账号读 ~/.claude.json 的 oauthAccount(displayName/emailAddress/组织类型/限额档)，敏感令牌在 .credentials.json 里、不碰。
fn claude_status_blocking() -> Result<serde_json::Value, String> {
    let none = serde_json::json!({ "version": "", "name": "", "email": "", "org": "", "tier": "" });
    let home = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).unwrap_or_default();
    if home.is_empty() {
        return Ok(none);
    }
    let version = claude_cli_version(&std::path::Path::new(&home).join(".claude"));
    let cfg = std::path::Path::new(&home).join(".claude.json");
    let (mut name, mut email, mut org, mut tier) = (String::new(), String::new(), String::new(), String::new());
    if let Ok(raw) = std::fs::read_to_string(&cfg) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(a) = v.get("oauthAccount") {
                let g = |k: &str| a.get(k).and_then(|x| x.as_str()).unwrap_or("").to_string();
                name = g("displayName");
                email = g("emailAddress");
                org = g("organizationType");
                tier = g("organizationRateLimitTier");
            }
        }
    }
    Ok(serde_json::json!({ "version": version, "name": name, "email": email, "org": org, "tier": tier }))
}

/// OblivionisAgent 自己的版本号 + 构建时间。构建时间=运行中 exe 的修改时间，约等于打包/部署那一刻。
/// 给左上角品牌名悬停用。一次性、纯读、不耗 token。
#[tauri::command]
fn app_version() -> serde_json::Value {
    let build_ms = std::env::current_exe()
        .ok()
        .and_then(|p| std::fs::metadata(p).ok())
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    serde_json::json!({ "version": env!("CARGO_PKG_VERSION"), "buildMs": build_ms })
}

// ── 阅读清单：Claude 生成的、给人看的报告/文档统一落在 ~/.oblivionis/reports/ ──────
// 与代码/配置改动彻底分开——只有显式写进这个目录的文件才会出现在 GUI 的「阅读清单」里。
fn reports_dir_path() -> std::path::PathBuf {
    let home = std::env::var("USERPROFILE").unwrap_or_else(|_| ".".to_string());
    std::path::Path::new(&home).join(".oblivionis").join("reports")
}

/// 显示（或聚焦）独立的「文档查看器」窗口——它是 tauri.conf 里声明的常驻隐藏窗（同 mascot 模式），
/// 点关闭=隐藏而非销毁，所以这里 get 一定拿得到，只 show/focus。
#[tauri::command]
fn open_md_viewer(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("mdviewer") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
        Ok(())
    } else {
        Err("文档查看器窗口未就绪".into())
    }
}

/// 单文档窗口：一个 md/html 一个窗口(没有左侧列表)，同一文件已开着就聚焦。关闭即销毁。
/// ⚠️ 必须是 async 命令：Windows 上在同步命令里建窗口会死锁(WebView2 要主线程配合)。
/// 权限见 capabilities/doc.json——只给最基本的，这类窗口会显示别人写的 html。
#[tauri::command]
async fn open_doc_window(app: tauri::AppHandle, path: String, base: String, dark: bool) -> Result<(), String> {
    use std::hash::{Hash, Hasher};
    let full = files::resolve(&path, &base).to_string_lossy().replace('/', "\\");
    if full.starts_with("\\\\") {
        return Err("不支持网络路径".into()); // 碰一下 UNC 就会把 Windows 凭据哈希发出去
    }
    let full = files::explorer_path(std::path::Path::new(&full));
    if doc_kind(&full.to_lowercase()).is_none() {
        return Err("只支持 .md / .html".into());
    }
    let p = std::path::PathBuf::from(&full);
    if !off_main("open_doc_window", move || p.is_file()).await? {
        return Err("文件不存在".into());
    }
    let mut h = std::collections::hash_map::DefaultHasher::new();
    norm_path(&full).hash(&mut h);
    let label = format!("doc-{:016x}", h.finish());
    if let Some(w) = app.get_webview_window(&label) {
        let _ = w.unminimize();
        let _ = w.set_focus();
        return Ok(());
    }
    let title = full.rsplit('\\').next().unwrap_or(&full).to_string();
    let bg = if dark { (0x10, 0x12, 0x16) } else { (0xfc, 0xfb, 0xf9) };
    tauri::WebviewWindowBuilder::new(&app, &label, tauri::WebviewUrl::App("index.html".into()))
        .title(title)
        .inner_size(980.0, 860.0)
        .min_inner_size(420.0, 320.0)
        .background_color(tauri::window::Color(bg.0, bg.1, bg.2, 255))
        .initialization_script(format!("window.__OBL_DOC__={}", serde_json::Value::from(full)))
        .build()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// 文档修改时间(ms)：单文档窗口据此自动刷新。
#[tauri::command]
async fn doc_mtime(path: String) -> Result<u64, String> {
    off_main("doc_mtime", move || {
        let m = std::fs::metadata(&path).and_then(|m| m.modified()).map_err(|e| e.to_string())?;
        Ok(m.duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0))
    })
    .await?
}

/// 打开/聚焦「节点编排」独立窗口（同 mdviewer：常驻、点关闭=隐藏，所以这里 get 一定拿得到）。
/// 节点画布从主视图右侧面板挪出来单开一窗，主视图让给终端 + 欢迎页，不再来回切。
#[tauri::command]
fn open_canvas_window(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("canvas") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
        Ok(())
    } else {
        Err("节点编排窗口未就绪".into())
    }
}

/// 路径归一化（去重用）：分隔符统一成 \、去尾斜杠、小写（Windows 大小写不敏感）。
fn norm_path(p: &str) -> String {
    p.replace('/', "\\").trim_end_matches('\\').to_lowercase()
}

/// 从 ~/.oblivionis/config.json 读出各「Claude 会话」节点的工作目录，去重整理成切换列表。
/// 多个会话同一目录 → 合并成一条并带上用到它的会话名。
fn session_dirs_blocking() -> Result<serde_json::Value, String> {
    let home = std::env::var("USERPROFILE").unwrap_or_else(|_| ".".to_string());
    let cfg = std::path::Path::new(&home).join(".oblivionis").join("config.json");
    let mut out: Vec<serde_json::Value> = Vec::new();
    let mut seen: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    if let Ok(raw) = std::fs::read_to_string(&cfg) {
        if let Ok(json) = serde_json::from_str::<serde_json::Value>(&raw) {
            let nodes = json.get("graph").and_then(|g| g.get("nodes")).and_then(|n| n.as_array());
            for n in nodes.into_iter().flatten() {
                if n.get("kind").and_then(|k| k.as_str()) != Some("claude-session") {
                    continue;
                }
                let cwd = n
                    .get("data")
                    .and_then(|d| d.get("cwd"))
                    .and_then(|c| c.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if cwd.is_empty() {
                    continue;
                }
                let label = n.get("label").and_then(|l| l.as_str()).unwrap_or("").to_string();
                let key = norm_path(&cwd);
                if let Some(&i) = seen.get(&key) {
                    if !label.is_empty() {
                        if let Some(arr) = out[i].get_mut("sessions").and_then(|s| s.as_array_mut()) {
                            if !arr.iter().any(|v| v.as_str() == Some(label.as_str())) {
                                arr.push(serde_json::Value::String(label));
                            }
                        }
                    }
                } else {
                    seen.insert(key, out.len());
                    let title = cwd
                        .trim_end_matches(['\\', '/'])
                        .rsplit(['\\', '/'])
                        .next()
                        .unwrap_or(&cwd)
                        .to_string();
                    let sessions = if label.is_empty() {
                        Vec::new()
                    } else {
                        vec![serde_json::Value::String(label)]
                    };
                    out.push(serde_json::json!({ "path": cwd, "title": title, "sessions": sessions }));
                }
            }
        }
    }
    Ok(serde_json::Value::Array(out))
}

/// 公共目录（`~/.oblivionis/reports`）的绝对路径，不存在则创建——供文档查看器作为「公共目录」。
#[tauri::command]
fn reports_dir() -> String {
    let dir = reports_dir_path();
    if !dir.exists() {
        let _ = std::fs::create_dir_all(&dir);
    }
    dir.to_string_lossy().to_string()
}

// 递归扫文档时跳过的重目录（Unity / 构建产物 / VCS 噪音）。按名小写匹配。
// 注意：不黑名单所有点目录——`.claude` / `.oblivionis` 这类含文档，必须保留。
fn doc_skip_dir(name: &str) -> bool {
    matches!(
        name.to_lowercase().as_str(),
        "library" | "temp" | "obj" | "bin" | "logs" | "build" | "builds"
            | "node_modules" | ".git" | ".svn" | ".hg" | ".vs" | ".idea"
            | ".gradle" | "target" | "dist" | "__pycache__" | ".next" | ".cache"
    )
}

/// 按文件名后缀判断是否文档（.md 渲染 / .html 内嵌显示），返回类型标记。
fn doc_kind(name_lower: &str) -> Option<&'static str> {
    if name_lower.ends_with(".md") || name_lower.ends_with(".markdown") {
        Some("md")
    } else if name_lower.ends_with(".html") || name_lower.ends_with(".htm") {
        Some("html")
    } else {
        None
    }
}

/// 递归列出某目录下所有 .md / .html（跳过重目录、限深度/数量）——防 Unity 工程百万文件拖死界面。
fn list_md_files_blocking(dir: String) -> Result<serde_json::Value, String> {
    let root = std::path::Path::new(&dir);
    if !root.is_dir() {
        return Ok(serde_json::json!({ "dir": dir, "files": [], "truncated": false, "exists": false }));
    }
    const MAX_FILES: usize = 4000;
    const MAX_DEPTH: usize = 12;
    let mut out: Vec<serde_json::Value> = Vec::new();
    let mut truncated = false;
    let mut stack: Vec<(std::path::PathBuf, usize)> = vec![(root.to_path_buf(), 0)];
    while let Some((d, depth)) = stack.pop() {
        if out.len() >= MAX_FILES {
            truncated = true;
            break;
        }
        let rd = match std::fs::read_dir(&d) {
            Ok(x) => x,
            Err(_) => continue,
        };
        for entry in rd.flatten() {
            let p = entry.path();
            let fname = entry.file_name().to_string_lossy().to_string();
            let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
            if is_dir {
                if depth < MAX_DEPTH && !doc_skip_dir(&fname) {
                    stack.push((p, depth + 1));
                }
                continue;
            }
            let ext = match doc_kind(&fname.to_lowercase()) {
                Some(e) => e,
                None => continue,
            };
            if out.len() >= MAX_FILES {
                truncated = true;
                break;
            }
            let meta = entry.metadata().ok();
            let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
            let modified_ms = meta
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|x| x.as_millis() as u64)
                .unwrap_or(0);
            let rel = p
                .strip_prefix(root)
                .unwrap_or(&p)
                .to_string_lossy()
                .replace('\\', "/");
            out.push(serde_json::json!({
                "name": fname, "path": p.to_string_lossy().to_string(),
                "rel": rel, "ext": ext, "size": size, "modifiedMs": modified_ms,
            }));
        }
    }
    out.sort_by(|a, b| {
        a["rel"].as_str().unwrap_or("").to_lowercase().cmp(&b["rel"].as_str().unwrap_or("").to_lowercase())
    });
    Ok(serde_json::json!({ "dir": dir, "files": out, "truncated": truncated, "exists": true }))
}

/// 读文本文档内容（.md / .html，UTF-8，限大小，防误读巨型文件）。
fn read_md_blocking(path: String) -> Result<String, String> {
    let p = std::path::Path::new(&path);
    let meta = std::fs::metadata(p).map_err(|e| e.to_string())?;
    const MAX: u64 = 8 * 1024 * 1024;
    if meta.len() > MAX {
        return Err(format!("文件过大（{} KB），超过 {} KB 上限", meta.len() / 1024, MAX / 1024));
    }
    std::fs::read_to_string(p).map_err(|e| e.to_string())
}

/// 把文本写到指定路径（用于循环节点「导出配置到工作目录」）。父目录不存在则建。返回写入的完整路径。
fn write_text_file_blocking(path: String, content: String) -> Result<String, String> {
    let p = std::path::Path::new(&path);
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(p, content.as_bytes()).map_err(|e| e.to_string())?;
    Ok(p.to_string_lossy().to_string())
}

/// 只认图片：其它类型一律拒(否则任意网页脚本能读 ~/.claude/.credentials.json 等)。
fn image_mime(p: &std::path::Path) -> Result<&'static str, String> {
    let ext = p.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    Ok(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        _ => return Err("只支持读取图片".into()),
    })
}

fn read_image(full: &std::path::Path, max_mb: u64) -> Result<Vec<u8>, String> {
    let meta = std::fs::metadata(full).map_err(|e| e.to_string())?;
    if meta.len() > max_mb * 1024 * 1024 {
        return Err(format!("图片过大（{} MB，上限 {max_mb} MB）", meta.len() / 1024 / 1024));
    }
    std::fs::read(full).map_err(|e| e.to_string())
}

/// 把本地图片读成 data URL——让 Markdown 里的相对路径图片在 webview 里直接显示，
/// 免去配置 Tauri asset 协议/scope。path 为相对路径时按 base（文件所在目录）解析。
fn read_file_b64_blocking(path: String, base: String) -> Result<String, String> {
    let full = files::resolve(&path, &base);
    let mime = image_mime(&full)?;
    Ok(format!("data:{};base64,{}", mime, b64_encode(&read_image(&full, 8)?)))
}

/// 极简 base64 编码（标准字母表 + padding）——避免为一处图片引入额外 crate。
fn b64_encode(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut s = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        s.push(T[((n >> 18) & 63) as usize] as char);
        s.push(T[((n >> 12) & 63) as usize] as char);
        s.push(if chunk.len() > 1 { T[((n >> 6) & 63) as usize] as char } else { '=' });
        s.push(if chunk.len() > 2 { T[(n & 63) as usize] as char } else { '=' });
    }
    s
}

// ── 飞书 App Secret：存进 Windows 凭据管理器，绝不明文落 config.json ─────────────
const KEYRING_SERVICE: &str = "OblivionisAgent";
const KEYRING_ACCOUNT: &str = "feishu-app-secret";

fn secret_entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT).map_err(|e| e.to_string())
}

/// 从凭据管理器读密钥；不存在/为空返回 None
fn read_feishu_secret() -> Option<String> {
    match secret_entry().ok()?.get_password() {
        Ok(s) if !s.is_empty() => Some(s),
        _ => None,
    }
}

/// 前端「保存并连接」时调用：把 App Secret 写进凭据管理器（留空=清除）。
#[tauri::command]
fn set_feishu_secret(value: String) -> Result<(), String> {
    let entry = secret_entry()?;
    if value.is_empty() {
        let _ = entry.delete_credential();
        return Ok(());
    }
    entry.set_password(&value).map_err(|e| e.to_string())
}

/// 前端用来决定 Secret 输入框 placeholder（「已保存（留空则沿用）」）——不把密钥本身拉到前端。
#[tauri::command]
fn has_feishu_secret() -> bool {
    read_feishu_secret().is_some()
}

/// 一次性迁移：旧 config.json 里若有明文 appSecret → 存进凭据管理器 + 把文件里那行清空。
/// 返回迁移到的密钥（供本次启动用）。仅在凭据管理器还没有密钥时才会走到这里。
fn migrate_plaintext_secret(cfg_path: &str) -> Option<String> {
    let raw = std::fs::read_to_string(cfg_path).ok()?;
    let mut json: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let secret = json.get("feishu")?.get("appSecret")?.as_str()?.to_string();
    if secret.is_empty() {
        return None;
    }
    secret_entry().ok()?.set_password(&secret).ok()?;
    if let Some(s) = json.get_mut("feishu").and_then(|f| f.get_mut("appSecret")) {
        *s = serde_json::Value::String(String::new());
    }
    if let Ok(pretty) = serde_json::to_string_pretty(&json) {
        let _ = std::fs::write(cfg_path, pretty);
    }
    Some(secret)
}

/// 本次启动要交给 bridge 的飞书密钥：凭据管理器优先；没有则尝试从旧 config.json 迁移。
fn feishu_secret_for_bridge(cfg_path: Option<&str>) -> Option<String> {
    read_feishu_secret().or_else(|| cfg_path.and_then(migrate_plaintext_secret))
}

// ============================================================
//  读盘/扫目录类命令一律「async + spawn_blocking」跑在后台线程。
//  ⚠️ Tauri v2 的同步 `fn` 命令跑在主线程(窗口事件循环)上：扫 Unity 大目录(list_md_files，
//  实测十几万条目 ~7s)、deep 扫近期 transcript(claude_stats，~80MB)时会把**所有窗口**一起卡死，
//  表现为"切界面卡 10s 再恢复"。放后台线程后最多只是那个面板在转圈。
//  超过 SLOW_MS 的调用写 ~/.oblivionis/ui-slow.log，下次再卡有据可查。
// ============================================================
const SLOW_MS: u128 = 300;

/// 本地时间 `YYYY-MM-DD HH:MM:SS.mmm`
fn local_timestamp() -> String {
    // SAFETY: SYSTEMTIME 全是 u16，零值合法；GetLocalTime 只往这个有效指针里写
    let t = unsafe {
        let mut t: windows_sys::Win32::Foundation::SYSTEMTIME = std::mem::zeroed();
        windows_sys::Win32::System::SystemInformation::GetLocalTime(&mut t);
        t
    };
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:03}",
        t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond, t.wMilliseconds
    )
}

fn log_slow(name: &str, ms: u128) {
    if ms < SLOW_MS {
        return;
    }
    let home = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).unwrap_or_default();
    if home.is_empty() {
        return;
    }
    let path = std::path::Path::new(&home).join(".oblivionis").join("ui-slow.log");
    // 防无限增长：超过 1MB 就截掉重写
    if std::fs::metadata(&path).map(|m| m.len() > 1024 * 1024).unwrap_or(false) {
        let _ = std::fs::remove_file(&path);
    }
    let ts = local_timestamp();
    // 多个线程(后台命令/PTY 写线程/心跳)会同时写：加锁 + 一次写整行，否则行会互相穿插(实测出现过)
    static LOG_LOCK: Mutex<()> = Mutex::new(());
    let _g = LOG_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = f.write_all(format!("{ts}\t{name}\t{ms}ms\n").as_bytes());
    }
}

/// 在后台阻塞线程池里跑 f，并记录慢调用。
async fn off_main<T: Send + 'static>(
    name: &'static str,
    f: impl FnOnce() -> T + Send + 'static,
) -> Result<T, String> {
    let t0 = std::time::Instant::now();
    let r = tauri::async_runtime::spawn_blocking(f).await.map_err(|e| format!("{name} 执行失败: {e}"));
    log_slow(name, t0.elapsed().as_millis());
    r
}

/// 打开终端：查会话文件(可能扫全部 project 目录)、读 config 解析技能、起 cmd/claude —— 都放后台线程。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn pty_open(
    app: tauri::AppHandle,
    cwd: String,
    bin: String,
    sid: String,
    fork_from: Option<String>,
    cols: u16,
    rows: u16,
    voice_lang: Option<String>,
) -> Result<String, String> {
    off_main("pty_open", move || pty_open_blocking(app, cwd, bin, sid, fork_from, cols, rows, voice_lang)).await?
}

/// 前端卡顿探针上报：JS 事件循环停顿 / longtask，写进同一个 ui-slow.log。
#[tauri::command]
fn log_ui_stall(what: String, ms: u64) {
    let what: String = what.chars().take(300).collect();
    log_slow(&format!("JS {what}"), ms as u128);
}

/// 主线程心跳：每秒往主线程(窗口事件循环)投一个空任务，量它隔多久才被执行。
/// 超过 1s 记 `MAIN-STALL`——说明卡在 Rust/WebView2 宿主主线程，而不是某个页面的 JS。
fn spawn_main_thread_watchdog(app: tauri::AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_secs(1));
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let t0 = std::time::Instant::now();
        if app
            .run_on_main_thread(move || {
                let _ = tx.send(());
            })
            .is_err()
        {
            return; // App 正在退出
        }
        if rx.recv_timeout(std::time::Duration::from_secs(300)).is_err() {
            log_slow("MAIN-STALL 主线程超过 300s 无响应", 300_000);
            continue;
        }
        let ms = t0.elapsed().as_millis();
        if ms >= 1000 {
            log_slow("MAIN-STALL 主线程被占用", ms);
        }
    });
}

#[tauri::command]
async fn context_estimate(
    cwd: String,
    session_id: String,
    since_mtime: Option<u64>,
) -> Result<serde_json::Value, String> {
    off_main("context_estimate", move || context_estimate_blocking(cwd, session_id, since_mtime)).await?
}

#[tauri::command]
async fn save_paste_image(b64: String, ext: String) -> Result<String, String> {
    off_main("save_paste_image", move || save_paste_image_blocking(b64, ext)).await?
}

#[tauri::command]
async fn claude_stats(deep: Option<bool>, tz_off_min: Option<i64>) -> Result<serde_json::Value, String> {
    off_main("claude_stats", move || claude_stats_blocking(deep, tz_off_min)).await?
}

#[tauri::command]
async fn claude_status() -> Result<serde_json::Value, String> {
    off_main("claude_status", claude_status_blocking).await?
}

#[tauri::command]
async fn session_dirs() -> Result<serde_json::Value, String> {
    off_main("session_dirs", session_dirs_blocking).await?
}

#[tauri::command]
async fn list_md_files(dir: String) -> Result<serde_json::Value, String> {
    off_main("list_md_files", move || list_md_files_blocking(dir)).await?
}

#[tauri::command]
async fn read_md(path: String) -> Result<String, String> {
    off_main("read_md", move || read_md_blocking(path)).await?
}

#[tauri::command]
async fn write_text_file(path: String, content: String) -> Result<String, String> {
    off_main("write_text_file", move || write_text_file_blocking(path, content)).await?
}

#[tauri::command]
async fn read_file_b64(path: String, base: String) -> Result<String, String> {
    off_main("read_file_b64", move || read_file_b64_blocking(path, base)).await?
}

/// 终端图片预览：原样返回字节(前端做成 blob URL)。录屏 GIF 常有几十 MB，走 base64 会又慢又占内存。
#[tauri::command]
async fn read_image_bytes(path: String, base: String) -> Result<tauri::ipc::Response, String> {
    off_main("read_image_bytes", move || {
        let full = files::resolve(&path, &base);
        image_mime(&full)?;
        read_image(&full, 300).map(tauri::ipc::Response::new)
    })
    .await?
}

/// 终端里一行文字中的盘符路径 → 实际存在的部分有多长、是不是目录。见 files::find_existing。
#[tauri::command]
async fn resolve_paths(texts: Vec<String>) -> Result<Vec<Option<files::Found>>, String> {
    off_main("resolve_paths", move || texts.iter().take(16).map(|t| files::find_existing(t)).collect()).await
}

#[tauri::command]
async fn clipboard_files() -> Result<Vec<String>, String> {
    off_main("clipboard_files", files::clipboard_files).await?
}

/// 把图片/文档文件本身复制到剪贴板(粘到飞书等保留 GIF 动画)。
#[tauri::command]
async fn copy_file(path: String, base: String) -> Result<(), String> {
    off_main("copy_file", move || {
        let full = files::resolve(&path, &base);
        if doc_kind(&full.to_string_lossy().to_lowercase()).is_none() {
            image_mime(&full)?;
        }
        if !full.is_file() {
            return Err("文件不存在".into());
        }
        files::copy_file(&full)
    })
    .await?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // 单实例：必须第一个注册。再次双击/打开只把已有主窗拉到前台，绝不开第二个 App——
        // 否则两个实例各自拉起 sidecar 抢 8920 端口 + 抢同一飞书长连接登录，会把后台服务整崩。
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_shell::init())
        // 原生文件夹选择弹窗（会话节点选 cwd 用）
        .plugin(tauri_plugin_dialog::init())
        // 自动更新（updater 查端点/下载安装签名包，process 用于装完重启）
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // 全局唤起热键：默认不注册，由前端按设置(默认关)动态 register/unregister(避免与别的软件撞键)
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .manage(BridgeProc::default())
        .manage(PtyState::default())
        .invoke_handler(tauri::generate_handler![
            pty_open, pty_write, pty_resize, pty_close, save_paste_image, open_path,
            context_estimate, claude_stats, claude_status, app_version, set_feishu_secret, has_feishu_secret,
            reports_dir, open_md_viewer, open_canvas_window, session_dirs, list_md_files, read_md, read_file_b64,
            write_text_file, log_ui_stall, reveal_path, read_image_bytes, resolve_paths, clipboard_files, copy_file,
            open_doc_window, doc_mtime
        ])
        .setup(|app| {
            spawn_main_thread_watchdog(app.handle().clone());
            if std::env::var("OBLIVIONIS_NO_SIDECAR").as_deref() != Ok("1") {
                if let Err(e) = spawn_bridge(app.handle()) {
                    eprintln!("[oblivionis] 启动 Bridge sidecar 失败: {e}");
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // 文档查看器：点关闭=隐藏而非销毁，保持常驻、随时可再 show（同 mascot 思路）。
            // 不拦的话它会被销毁 → 下次 open_md_viewer get 不到 → "打不开"。
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "mdviewer" || window.label() == "canvas" {
                    api.prevent_close();
                    let _ = window.hide();
                    return;
                }
            }
            // 只有「主窗」销毁才等于应用退出 → 才杀后台服务。
            // 闪屏(splashscreen)/小人(mascot)/文档窗各自关闭也会触发 Destroyed，绝不能误杀 sidecar——
            // 曾导致闪屏 3s 后自动关闭就把刚起来的后台服务杀掉，表现为"刚连上又断了、再也起不来"。
            if matches!(event, tauri::WindowEvent::Destroyed) && window.label() == "main" {
                let app = window.app_handle();
                if let Some(state) = app.try_state::<BridgeProc>() {
                    if let Some(child) = state.0.lock().unwrap().take() {
                        let _ = child.kill();
                    }
                }
                // 关主窗=用户要退出整个 App。但 mascot / 文档窗是「隐藏常驻窗」(启动即建、只 show/hide
                // 从不销毁)，只要它们还在，进程就不退出 → 留下没有可见窗口的僵尸进程：单实例锁没释放，
                // 下次启动只会去聚焦这个僵尸 → 表现为"打不开"。所以这里显式退出，连带关掉它们、
                // 结束进程、释放单实例锁。（这也是之前反复攒出多个实例、互抢端口的总根子。）
                app.exit(0);
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

fn spawn_bridge(app: &tauri::AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    // 配置固定在用户主目录，安装目录通常不可写：%USERPROFILE%\.oblivionis\config.json
    let cfg = std::env::var("USERPROFILE")
        .ok()
        .map(|h| format!("{h}\\.oblivionis\\config.json"));

    let mut cmd = app.shell().sidecar("oblivionis-bridge")?;
    if let Some(path) = &cfg {
        cmd = cmd.env("OBLIVIONIS_CONFIG", path);
    }
    // 飞书 App Secret：从 Windows 凭据管理器读出（或首次从旧 config.json 迁移），经 env 交给 bridge。
    // 这样密钥既不明文落 config.json，也不经 WS 广播；bridge 仅在内存里用。
    if let Some(secret) = feishu_secret_for_bridge(cfg.as_deref()) {
        cmd = cmd.env("OBLIVIONIS_FEISHU_SECRET", secret);
    }
    let (mut rx, child) = cmd.spawn()?;
    app.state::<BridgeProc>().0.lock().unwrap().replace(child);

    tauri::async_runtime::spawn(async move {
        while let Some(event) = rx.recv().await {
            match event {
                CommandEvent::Stdout(b) | CommandEvent::Stderr(b) => {
                    print!("[bridge] {}", String::from_utf8_lossy(&b));
                }
                _ => {}
            }
        }
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn timestamp_shape() {
        let s = super::local_timestamp();
        println!("{s}");
        let shape: String = s.chars().map(|c| if c.is_ascii_digit() { '0' } else { c }).collect();
        assert_eq!(shape, "0000-00-00 00:00:00.000");
    }
}
