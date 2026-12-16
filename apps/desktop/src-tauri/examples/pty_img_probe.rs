// 终端图片协议探针：在 ConPTY 里让子进程输出 iTerm2(OSC 1337)/Sixel/Kitty 图片序列，
// 看读端能否原样收到(= ConPTY 透传)。运行：cargo run --example pty_img_probe
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use std::io::Read;

fn main() {
    let sys = native_pty_system();
    let pair = sys.openpty(PtySize { rows: 24, cols: 100, pixel_width: 0, pixel_height: 0 }).expect("openpty");
    let js = r#"
const E='\x1b';
process.stdout.write('A1['+E+']1337;File=inline=1;size=3:QUJD\x07]A1\r\n');
process.stdout.write('S1['+E+'Pq#0;2;100;0;0#0~~~~-'+E+'\\]S1\r\n');
process.stdout.write('K1['+E+'_Gf=100,a=T;QUJD'+E+'\\]K1\r\n');
setTimeout(()=>process.exit(0),300);
"#;
    let mut cmd = CommandBuilder::new("node");
    cmd.arg("-e");
    cmd.arg(js);
    for (k, v) in std::env::vars() {
        cmd.env(k, v);
    }
    let mut child = pair.slave.spawn_command(cmd).expect("spawn");
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().expect("reader");
    let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 || tx.send(buf[..n].to_vec()).is_err() {
                break;
            }
        }
    });
    let mut out = Vec::new();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(4);
    while std::time::Instant::now() < deadline {
        if let Ok(b) = rx.recv_timeout(std::time::Duration::from_millis(200)) {
            out.extend(b);
        }
    }
    let _ = child.kill();
    let s = String::from_utf8_lossy(&out);
    for tag in ["A1", "S1", "K1"] {
        let a = s.find(&format!("{tag}[")).map(|i| i + 3);
        let b = s.find(&format!("]{tag}"));
        let inner = match (a, b) {
            (Some(a), Some(b)) if b >= a => s[a..b].escape_debug().to_string(),
            _ => "<markers missing>".into(),
        };
        println!("{tag}: {inner}");
    }
}
