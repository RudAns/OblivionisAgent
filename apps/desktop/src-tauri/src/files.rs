//! 终端里的「文件」相关：路径识别(目录/带空格的文件)、资源管理器打开、剪贴板里的文件(CF_HDROP)读写。

use std::os::windows::process::CommandExt;
use std::path::{Component, Path, PathBuf};

/// 相对路径按 base(会话 cwd) 解析。
pub fn resolve(path: &str, base: &str) -> PathBuf {
    let p = Path::new(path.trim());
    if p.is_absolute() || base.is_empty() {
        p.to_path_buf()
    } else {
        Path::new(base).join(p)
    }
}

/// 整理成 explorer 认得的样子：反斜杠、去掉 `.`/`..` 和末尾分隔符。
/// explorer 不认正斜杠和末尾带引号的反斜杠——会不报错地打开「文档」。
pub fn explorer_path(p: &Path) -> String {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out.to_string_lossy().replace('/', "\\")
}

fn explorer(raw: String) -> Result<(), String> {
    // raw_arg：explorer 自己解析命令行，逗号在引号外会被当成开关分隔符，所以一律自己加引号
    std::process::Command::new("explorer.exe").raw_arg(raw).spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// 用资源管理器打开目录 / 用默认程序打开文件(调用方负责校验类型)。
pub fn explorer_open(p: &Path) -> Result<(), String> {
    let s = explorer_path(p);
    // 盘符根 `D:\` 不能加引号(`"D:\"` 里 \" 会被当转义)
    explorer(if s.ends_with('\\') { s } else { format!("\"{s}\"") })
}

/// 在资源管理器里选中该文件。
pub fn explorer_reveal(p: &Path) -> Result<(), String> {
    explorer(format!("/select,\"{}\"", explorer_path(p)))
}

#[derive(serde::Serialize, Debug, PartialEq)]
pub struct Found {
    /// 命中的长度(UTF-16 单位，和 JS 字符串下标一致)
    pub len: usize,
    pub dir: bool,
}

/// text 以盘符开头、后面跟着一行里剩下的所有文字；找出其中真实存在的最长路径。
/// 终端文本没有标记路径到哪结束(目录没有扩展名、文件名可能带空格/中文)，只能问文件系统。
pub fn find_existing(text: &str) -> Option<Found> {
    let ch: Vec<char> = text.chars().take(600).collect();
    let is_sep = |c: char| c == '\\' || c == '/';
    if ch.len() < 3 || !ch[0].is_ascii_alphabetic() || ch[1] != ':' || !is_sep(ch[2]) {
        return None;
    }
    // 文件名里不可能出现的字符 = 硬边界；制表符(│ 等)是表格边框
    let illegal = |c: char| c.is_control() || "\"<>|*?:".contains(c) || ('\u{2500}'..='\u{257f}').contains(&c);
    let end = ch.iter().skip(3).position(|&c| illegal(c)).map_or(ch.len(), |i| i + 3);
    let mut cur = PathBuf::from(ch[..3].iter().collect::<String>());
    if !cur.is_dir() {
        return None;
    }
    let done = |chars: usize, dir: bool| Some(Found { len: ch[..chars].iter().map(|c| c.len_utf16()).sum(), dir });
    let mut pos = 3;
    loop {
        while pos < end && is_sep(ch[pos]) {
            pos += 1;
        }
        if pos >= end {
            return done(pos, true);
        }
        let stop = (pos..end).find(|&i| is_sep(ch[i])).unwrap_or(end);
        // 中间段必须整段是个目录才往下走
        if stop < end && !ch[stop - 1].is_whitespace() {
            let next = cur.join(ch[pos..stop].iter().collect::<String>());
            if next.is_dir() {
                cur = next;
                pos = stop;
                continue;
            }
        }
        // 最后一段：从长到短试，只在像"词边界"的地方截
        for cut in (pos + 1..=stop.min(pos + 255)).rev() {
            if !boundary(&ch, cut) {
                continue;
            }
            let cand = cur.join(ch[pos..cut].iter().collect::<String>());
            if let Ok(m) = std::fs::metadata(&cand) {
                return done(cut, m.is_dir());
            }
        }
        // 这一段压根不是路径(如 `Logs\ 下，…`) → 就到上一级目录为止；像个文件名却不存在 → 不误导，不给链接
        let c = ch[pos];
        return if c.is_alphanumeric() || "._-~$@#%&+".contains(c) { None } else { done(pos, true) };
    }
}

/// 能否在 cut 处(ch[cut-1] 与 ch[cut] 之间)结束一个文件名。
fn boundary(ch: &[char], cut: usize) -> bool {
    let prev = ch[cut - 1];
    if prev.is_whitespace() || prev == '.' {
        return false; // Windows 会忽略末尾空格/点，别把它们算进链接
    }
    let Some(&next) = ch.get(cut) else { return true };
    match next {
        c if c.is_ascii_alphanumeric() => false,
        c if c.is_alphanumeric() => prev.is_ascii(), // `Logs下面`：英文接中文算断开，中文接中文不算
        '_' | '-' | '~' | '$' | '@' | '#' | '+' | '&' | '=' | '%' => false,
        '.' => !ch.get(cut + 1).is_some_and(|c| c.is_ascii_alphanumeric()),
        _ => true,
    }
}

// ── 剪贴板里的文件 ───────────────────────────────────────────────

use windows_sys::Win32::Foundation::{GlobalFree, HANDLE};
use windows_sys::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard, SetClipboardData,
};
use windows_sys::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
use windows_sys::Win32::System::Ole::CF_HDROP;
use windows_sys::Win32::UI::Shell::DragQueryFileW;

struct ClipGuard;
impl ClipGuard {
    /// 剪贴板可能正被别的程序占着，重试约 200ms。
    fn open() -> Result<Self, String> {
        for _ in 0..20 {
            if unsafe { OpenClipboard(std::ptr::null_mut()) } != 0 {
                return Ok(ClipGuard);
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        Err("剪贴板正被其它程序占用".into())
    }
}
impl Drop for ClipGuard {
    fn drop(&mut self) {
        unsafe { CloseClipboard() };
    }
}

/// 剪贴板里复制的文件/文件夹(资源管理器、飞书等的「复制」)；没有则为空。
pub fn clipboard_files() -> Result<Vec<String>, String> {
    unsafe {
        if IsClipboardFormatAvailable(CF_HDROP as u32) == 0 {
            return Ok(vec![]);
        }
        let _g = ClipGuard::open()?;
        let h = GetClipboardData(CF_HDROP as u32);
        if h.is_null() {
            return Ok(vec![]);
        }
        let n = DragQueryFileW(h, u32::MAX, std::ptr::null_mut(), 0);
        let mut out = Vec::new();
        for i in 0..n {
            let len = DragQueryFileW(h, i, std::ptr::null_mut(), 0);
            let mut buf = vec![0u16; len as usize + 1];
            let got = DragQueryFileW(h, i, buf.as_mut_ptr(), buf.len() as u32);
            if got > 0 {
                out.push(String::from_utf16_lossy(&buf[..got as usize]));
            }
        }
        Ok(out)
    }
}

/// 把文件本身放进剪贴板(等同资源管理器里 Ctrl+C)。GIF 只有这样粘到飞书/微信才会动——
/// 复制成位图只剩一帧。
pub fn copy_file(p: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    let full = PathBuf::from(explorer_path(p));
    // DROPFILES 头(20 字节)：pFiles=20, pt=(0,0), fNC=0, fWide=1；后接 UTF-16 路径 + 双 0 结尾
    let mut bytes: Vec<u8> = Vec::new();
    for v in [20u32, 0, 0, 0, 1] {
        bytes.extend(v.to_le_bytes());
    }
    for u in full.as_os_str().encode_wide().chain([0, 0]) {
        bytes.extend(u.to_le_bytes());
    }
    unsafe {
        let _g = ClipGuard::open()?;
        let mem = GlobalAlloc(GMEM_MOVEABLE, bytes.len());
        if mem.is_null() {
            return Err("内存不足".into());
        }
        let dst = GlobalLock(mem) as *mut u8;
        if dst.is_null() {
            GlobalFree(mem);
            return Err("内存锁定失败".into());
        }
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), dst, bytes.len());
        GlobalUnlock(mem);
        EmptyClipboard();
        // 成功后内存归系统；失败才由我们释放
        if SetClipboardData(CF_HDROP as u32, mem as HANDLE).is_null() {
            GlobalFree(mem);
            return Err("写入剪贴板失败".into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(root: &Path, tail: &str) -> Option<(String, bool)> {
        let text = format!("{}\\{tail}", root.display());
        let f = find_existing(&text)?;
        let u: Vec<u16> = text.encode_utf16().take(f.len).collect();
        let s = String::from_utf16(&u).unwrap();
        Some((s[root.display().to_string().len()..].to_string(), f.dir))
    }

    #[test]
    fn finds_longest_existing_path() {
        let root = std::env::temp_dir().join(format!("obl-files-test-{}", std::process::id()));
        std::fs::create_dir_all(root.join("Logs")).unwrap();
        std::fs::create_dir_all(root.join("my docs")).unwrap();
        for f in ["Logs\\SLG直升机-旋翼残影-1五架近景.gif", "my docs\\说明 v2.md", "直升机LOD对比_已修复.gif"] {
            std::fs::write(root.join(f), b"x").unwrap();
        }
        let hit = |s: &str, d: bool| Some((s.to_string(), d));
        // 截图里的原句
        assert_eq!(found(&root, "Logs\\ 下，12-26 17:44 录的："), hit("\\Logs\\", true));
        assert_eq!(found(&root, "Logs 是工程的日志目录"), hit("\\Logs", true));
        assert_eq!(found(&root, "Logs下面"), hit("\\Logs", true));
        assert_eq!(found(&root, "Logs。"), hit("\\Logs", true));
        assert_eq!(found(&root, "Logs."), hit("\\Logs", true));
        assert_eq!(found(&root, "Logs，"), hit("\\Logs", true));
        assert_eq!(
            found(&root, "Logs\\SLG直升机-旋翼残影-1五架近景.gif │ 约 32 MB │"),
            hit("\\Logs\\SLG直升机-旋翼残影-1五架近景.gif", false)
        );
        assert_eq!(found(&root, "直升机LOD对比_已修复.gif（约 6 MB）。"), hit("\\直升机LOD对比_已修复.gif", false));
        assert_eq!(found(&root, "my docs\\说明 v2.md 看一下"), hit("\\my docs\\说明 v2.md", false));
        // 不存在的：不能拿上级目录冒充
        assert_eq!(found(&root, "Logs\\missing.gif"), None);
        assert_eq!(found(&root, "Logs2"), None);
        assert_eq!(found(&root, "Logs-old"), None);
        assert_eq!(found(&root, "Logs.bak"), None);
        assert_eq!(find_existing("https://a/b"), None);
        assert_eq!(find_existing("C:"), None);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn explorer_path_is_normalized() {
        assert_eq!(explorer_path(Path::new("C:/a/./b/../c/")), "C:\\a\\c");
        assert_eq!(explorer_path(Path::new("D:\\")), "D:\\");
    }
}
