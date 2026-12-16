# 随包 ConPTY

`conpty.dll` + `OpenConsole.exe` 取自微软官方 NuGet 包
[Microsoft.Windows.Console.ConPTY](https://www.nuget.org/packages/Microsoft.Windows.Console.ConPTY)
**1.25.261109001**（x64，MIT，源码 https://github.com/microsoft/terminal ），未修改，均带微软 Authenticode 签名。

| 文件 | 包内路径 | SHA-256 |
|---|---|---|
| conpty.dll | runtimes/win-x64/native/conpty.dll | E971856F89748DC3B458125E9AFDD79B5E9574A7C937676116D3CBBD3B71F492 |
| OpenConsole.exe | build/native/runtimes/x64/OpenConsole.exe | B17E48B07EF153B420F0A6E178BACD31FB4C3390E21AE746586213FC0719A775 |

**为什么要它**：系统自带(inbox) ConPTY 会吞掉 Kitty 图形(APC)和 Sixel(DCS)序列；新版原样放行，
claude（`CLAUDE_CODE_FORCE_TERMINAL_IMAGES=1`）读图时画的缩略图才能到达 xterm（`src/panels/kittyImages.ts` 渲染）。

**怎么生效**：`lib.rs` 的 `conpty_decide` 在首个终端打开前按完整路径 `LoadLibraryW` 预加载它，
portable-pty 随后 `LoadLibrary("conpty.dll")` 拿到的就是这份。设置「终端内显示图片」关掉 = 不预加载 = 走系统 ConPTY。
两个文件必须同目录（conpty.dll 在自己目录找 OpenConsole.exe）。

**升级**：下载新版 nupkg（zip）取同路径两个文件替换，核对签名，更新上表；跑 `examples/pty_img_probe`
（把两个文件复制到 `target/debug/examples/` 后）确认三种图片序列都能穿过。
