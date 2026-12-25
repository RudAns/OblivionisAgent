// 实测：global-hotkey(=tauri 全局快捷键插件底层)在 Windows 上按住/松开是否各报一次 Pressed/Released，
// 按住期间会不会重复报 Pressed(语音热键「按住说话」依赖这两点)。
// 用法：cargo run --example hotkey_hold -- [热键，默认 F9] [监听秒数，默认 10]
// 运行期间按住再松开该热键；或用 SendInput/keybd_event 模拟。
use global_hotkey::{hotkey::HotKey, GlobalHotKeyEvent, GlobalHotKeyManager};
use std::str::FromStr;
use std::time::{Duration, Instant};

#[link(name = "user32")]
extern "system" {
    fn PeekMessageW(msg: *mut [u8; 48], hwnd: isize, min: u32, max: u32, remove: u32) -> i32;
    fn TranslateMessage(msg: *const [u8; 48]) -> i32;
    fn DispatchMessageW(msg: *const [u8; 48]) -> isize;
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let key = args.get(1).cloned().unwrap_or_else(|| "F9".into());
    let secs: u64 = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(10);
    let mgr = GlobalHotKeyManager::new().expect("manager");
    let hk = HotKey::from_str(&key).expect("parse hotkey");
    mgr.register(hk).expect("register");
    println!("registered {key}; listening {secs}s");
    let rx = GlobalHotKeyEvent::receiver();
    let t0 = Instant::now();
    let mut msg = [0u8; 48];
    while t0.elapsed() < Duration::from_secs(secs) {
        // 热键消息投递到本线程的隐藏窗口，需要泵消息
        unsafe {
            while PeekMessageW(&mut msg, 0, 0, 0, 1) != 0 {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
        while let Ok(ev) = rx.try_recv() {
            println!("[{:.2}s] {:?}", t0.elapsed().as_secs_f64(), ev.state);
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    let _ = mgr.unregister(hk);
}
