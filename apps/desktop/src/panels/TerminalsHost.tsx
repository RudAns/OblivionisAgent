import { useEffect, useRef, useState } from "react";
import { Terminal, type ILink } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import "@xterm/xterm/css/xterm.css";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { usePointerReorder } from "../usePointerReorder.js";
import { useT } from "../i18n/index.js";
import { DOC_RE, openDocWindow } from "./DocWindow.js";
import { VOICE_EVENT, VOICE_STATUS_EVENT, createVoiceController, readPrompt, type VoiceEventDetail } from "../voice.js";

/** 终端配色：深色(GitHub Dark Dimmed 系) / 浅色(GitHub Light 系)。切主题时整套替换。 */
const TERM_THEME_DARK = {
  background: "#1b1e24",
  foreground: "#dce3ec",
  cursor: "#4f8cff",
  cursorAccent: "#1b1e24",
  selectionBackground: "#2e4f8855",
  black: "#21262e",
  red: "#f47067",
  green: "#57ab5a",
  yellow: "#e0b13e",
  blue: "#539bf5",
  magenta: "#b083f0",
  cyan: "#39c5cf",
  white: "#adbac7",
  brightBlack: "#636e7b",
  brightRed: "#ff938a",
  brightGreen: "#6bc46d",
  brightYellow: "#f0cd58",
  brightBlue: "#6cb6ff",
  brightMagenta: "#dcbdfb",
  brightCyan: "#56d4dd",
  brightWhite: "#cdd9e5",
};
const TERM_THEME_LIGHT = {
  background: "#fcfbf9", // 近白(与画布 --term-bg 一致)；用户要求比原暖纸色再白一点
  foreground: "#2a2925",
  cursor: "#c96442",
  cursorAccent: "#fcfbf9",
  selectionBackground: "#c9644230",
  black: "#24292f",
  red: "#cf222e",
  green: "#116329",
  yellow: "#7d4e00",
  blue: "#0969da",
  magenta: "#8250df",
  cyan: "#1b7c83",
  white: "#6e7781",
  brightBlack: "#57606a",
  brightRed: "#a40e26",
  brightGreen: "#1a7f37",
  brightYellow: "#633c01",
  brightBlue: "#218bff",
  brightMagenta: "#a475f9",
  brightCyan: "#3192aa",
  brightWhite: "#8c959f",
};
const termTheme = (t: "dark" | "light") => (t === "light" ? TERM_THEME_LIGHT : TERM_THEME_DARK);

/** 搜索命中高亮（与主题强调色一致） */
const SEARCH_DECORATIONS = {
  matchBackground: "#3a4d2f",
  matchBorder: "#57ab5a",
  matchOverviewRuler: "#57ab5a",
  activeMatchBackground: "#6e5524",
  activeMatchBorder: "#ffb84d",
  activeMatchColorOverviewRuler: "#ffb84d",
};

export interface TermInfo {
  nodeId: string;
  label: string;
  cwd: string;
  bin: string;
  sid: string;
  /** 「⑂ Fork 会话」分出的节点：sid 的会话还没落盘时从这条会话 fork(见 lib.rs pty_open) */
  forkFrom?: string;
  /** 绑了语音热键：claude 听写语言(如 "korean")。终端启动时定型，见 voice.ts / lib.rs voice_launch */
  voice?: string;
}

function inTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/** 输入框上方的附件芯片：图片=缩略图+尺寸(点击放大)；md/html=图标+类型(点击用独立窗口打开) */
interface ImgChip {
  url: string; // blob URL（缩略图/放大用）；文档没有，为空
  name: string;
  w: number;
  h: number;
  path: string; // 已写进 claude 输入的临时文件路径
}

const IMG_RE = /\.(?:png|jpe?g|gif|webp|bmp|svg)$/i;
const IMG_MIME: Record<string, string> = { jpg: "image/jpeg", svg: "image/svg+xml" };
const baseName = (p: string) => p.split(/[\\/]/).pop() || p;

/** 读本地图片 → blob URL(用完要 revoke)。走原始字节而非 base64：录屏 GIF 常有几十 MB。 */
async function loadImageBlob(path: string, base: string): Promise<string> {
  const buf = await invoke<ArrayBuffer>("read_image_bytes", { path, base });
  const ext = path.split(".").pop()!.toLowerCase();
  return URL.createObjectURL(new Blob([buf], { type: IMG_MIME[ext] ?? `image/${ext}` }));
}

function imageSize(url: string): Promise<{ w: number; h: number }> {
  return new Promise((res) => {
    const im = new Image();
    im.onload = () => res({ w: im.naturalWidth, h: im.naturalHeight });
    im.onerror = () => res({ w: 0, h: 0 });
    im.src = url;
  });
}

/**
 * 单个持久化终端：只在挂载时创建一次 xterm + PTY；切到别的终端/标签只是隐藏(display:none)，
 * 不销毁、不关闭 PTY —— 所以会话状态一直保活。只有显式关闭(从父组件移除)才 dispose。
 */
function TerminalView({
  info,
  active,
  repaintTick,
  theme,
  onActivity,
  onTaskDone,
}: {
  info: TermInfo;
  active: boolean;
  repaintTick: number;
  theme: "dark" | "light";
  /** 终端有输出=正在运行，停 700ms=空闲。用于侧栏「扫光」 */
  onActivity?: (running: boolean) => void;
  /** 一次"用户发起的正式任务"跑完（区别于打开会话时 claude 启动的输出）→ 完成红旗 */
  onTaskDone?: () => void;
}) {
  const tr = useT();
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const webglRef = useRef<WebglAddon | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const ptyIdRef = useRef<string | null>(null);
  const onActivityRef = useRef(onActivity);
  onActivityRef.current = onActivity;
  const onTaskDoneRef = useRef(onTaskDone);
  onTaskDoneRef.current = onTaskDone;
  const actReportRef = useRef(false);
  const actTimerRef = useRef<number | undefined>(undefined);
  // 用户在本终端按过键没（真·键盘事件，不含 xterm 对程序查询的自动应答）→ 区分"任务"与"启动噪音"
  const userInputAtRef = useRef(0); // 用户最近一次亲手输入的时刻(语音热键据此避免抢发)
  const typedRef = useRef(false);
  const searchRef = useRef<SearchAddon | null>(null);
  /** PTY resize 的统一入口（带尺寸比对 + 清缓冲迎接 ConPTY 重放），供激活/重绘 effect 使用 */
  const ptySizeRef = useRef<{ send: (c: number, r: number) => void; seed: (c: number, r: number) => void } | null>(
    null,
  );
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchText, setSearchText] = useState("");
  const [imgChips, setImgChips] = useState<ImgChip[]>([]);
  const [zoomChip, setZoomChip] = useState<ImgChip | null>(null);
  // 终端里图片路径的悬停缩略图(url 空=加载中，err=读取失败)
  const [hoverImg, setHoverImg] = useState<{ url: string; x: number; y: number; err?: string } | null>(null);
  // 图片/文档的右键菜单(放大图 / 芯片 / 终端里的路径)
  const [imgMenu, setImgMenu] = useState<{ x: number; y: number; path: string } | null>(null);
  const [tip, setTip] = useState<{ text: string; bad: boolean } | null>(null); // 右下角小提示
  const [dropOver, setDropOver] = useState(false); // 正拖着文件悬在终端上
  useEffect(() => {
    if (!tip) return;
    const id = window.setTimeout(() => setTip(null), tip.bad ? 6000 : 2500);
    return () => window.clearTimeout(id);
  }, [tip]);
  const openImgMenu = (e: { preventDefault: () => void; stopPropagation: () => void; clientX: number; clientY: number }, path: string) => {
    e.preventDefault();
    e.stopPropagation();
    setHoverImg(null);
    setImgMenu({ x: Math.min(e.clientX, window.innerWidth - 200), y: Math.min(e.clientY, window.innerHeight - 170), path });
  };
  const openDoc = (path: string) => {
    openDocWindow(path, info.cwd || "").catch((e) => setTip({ text: `${baseName(path)}：${String(e)}`, bad: true }));
  };
  const runImgMenu = (cmd: "copy_file" | "open_path" | "reveal_path") => {
    const path = imgMenu?.path;
    setImgMenu(null);
    termRef.current?.focus();
    if (!path) return;
    invoke(cmd, { path, base: info.cwd || "" }).then(
      () => cmd === "copy_file" && setTip({ text: tr("已复制 {0}", baseName(path)), bad: false }),
      (e) => setTip({ text: String(e), bad: true }),
    );
  };
  const chipsRef = useRef<ImgChip[]>([]); // 给卸载时统一 revoke blob URL
  const addChip = (c: ImgChip) =>
    setImgChips((cs) => {
      const n = [...cs, c];
      chipsRef.current = n;
      return n;
    });
  const removeChip = (i: number) =>
    setImgChips((cs) => {
      const c = cs[i];
      if (c) URL.revokeObjectURL(c.url);
      const n = cs.filter((_, j) => j !== i);
      chipsRef.current = n;
      return n;
    });
  const clearChips = () => {
    chipsRef.current.forEach((c) => URL.revokeObjectURL(c.url));
    chipsRef.current = [];
    setImgChips([]);
  };
  const clearChipsRef = useRef(clearChips);
  clearChipsRef.current = clearChips;
  // 缩略图芯片浮层"贴着 claude 输入框上方"的底部偏移(px)，由 measureRef 按输入框实际位置动态算
  const [chipBottom, setChipBottom] = useState(64);
  const measureRef = useRef<() => number>(() => 64);
  const inputTextRef = useRef<() => string | null>(() => null); // 读 claude 输入框当前文本(null=读不到，别误清)
  // 卸载时统一释放所有缩略图 blob URL
  useEffect(() => () => chipsRef.current.forEach((c) => URL.revokeObjectURL(c.url)), []);
  // 有芯片时轻量轮询：① 让浮层跟着输入框走；② 若路径已离开输入框(=消息已发送)就清空芯片。
  // 这条兜住"贴图是异步加的、回车比芯片先到"的竞态——回车清不掉时这里也能清。
  useEffect(() => {
    if (!imgChips.length) return;
    setChipBottom(measureRef.current());
    const tick = () => {
      const txt = inputTextRef.current();
      // 只有"读到了输入框、但路径已不在其中"才清(=已发送/已删)；读不到(null)不动，避免误清
      if (txt !== null && chipsRef.current.length && !chipsRef.current.some((c) => txt.includes(c.name.replace(/\s+/g, "")))) {
        clearChipsRef.current();
      } else {
        setChipBottom(measureRef.current());
      }
    };
    const id = window.setInterval(tick, 150);
    return () => window.clearInterval(id);
  }, [imgChips.length]);
  const activeRef = useRef(active);
  activeRef.current = active;

  useEffect(() => {
    if (!hostRef.current || !inTauri()) return;
    const host = hostRef.current;

    // 终端字号：Ctrl +/-/0 调整并持久化(9–28)；原先写死 14，改成读存档
    const FS_KEY = "oblivionis-term-fontsize";
    const clampFs = (n: number) => Math.max(9, Math.min(28, n));
    let initFs = 14;
    try {
      const s = parseInt(localStorage.getItem(FS_KEY) || "", 10);
      if (Number.isFinite(s)) initFs = clampFs(s);
    } catch {
      /* ignore */
    }

    const term = new Terminal({
      fontSize: initFs,
      // 英文等宽 Cascadia Mono；符号(◇✻→等)优先 Segoe UI Symbol(与拉丁字形基线协调，
      // 避免从中文字体取形显得漂浮)；中文 Noto Sans SC(最接近 macOS 苹方)，回退雅黑
      fontFamily:
        "'Cascadia Mono', 'Cascadia Code', Consolas, 'Segoe UI Symbol', 'Noto Sans SC', 'Microsoft YaHei', 'Courier New', monospace",
      fontWeight: 400,
      // 行高全局统一（xterm 无法只调某些行）；1.05 让相邻文字行更透气
      lineHeight: 1.05,
      letterSpacing: 0,
      cursorBlink: true,
      scrollback: 8000,
      // unicode-graphemes 插件走 xterm 的 proposed API，必须显式允许（VS Code 同款做法）
      allowProposedApi: true,
      // 16 色 ANSI 精修，按当前明暗主题取（切主题时 effect 里整套替换）
      theme: termTheme(themeRef.current),
    });
    termRef.current = term;
    const fit = new FitAddon();
    fitRef.current = fit;
    term.loadAddon(fit);
    term.open(host);

    // WebGL 渲染器。中文乱码的根因(图集页合并损坏)已由上游 xterm PR #5883 修复，
    // 我们锁定在包含该修复的 6.1-beta/0.20-beta 构建(与 VS Code 消费同一渠道)，无需再定时刷图集。
    let webgl: WebglAddon | null = null;
    try {
      // customGlyphs:false → 制表符(─╭╮╰╯等)改用字体渲染而非矢量自定义字形。
      // 实测(pty_diamond)claude 输出里没有任何菱形字符，分隔线上漂浮的 ◇ 是
      // 自定义字形在非整数行高(1.05)+WebGL 下画歪的产物；Cascadia 字体自带完整制表符。
      webgl = new WebglAddon({ customGlyphs: false });
      webgl.onContextLoss(() => {
        try {
          webgl?.dispose();
        } catch {
          /* ignore */
        }
        webgl = null;
        webglRef.current = null;
        // GPU 重置(睡眠唤醒/最小化还原)后别永久退回慢得多的 DOM 渲染器：标脏，下次可见时重建 WebGL
        themeDirtyRef.current = true;
      });
      term.loadAddon(webgl);
      webglRef.current = webgl;
    } catch {
      webgl = null; // WebGL 不可用则回退默认 DOM 渲染器
    }
    // Unicode 宽度对齐：xterm 默认 Unicode 6 宽度表把 ✅ 等 emoji 算 1 列，而 claude 按
    // 现代宽度(emoji=2列)排版表格 → 每个 emoji 差 1 列、表格右边框漂移。
    // 用 unicode11（VS Code 同款，与 WebGL 渲染器久经考验）；不用 unicode-graphemes——
    // 它在 beta 里与 WebGL 组合会黑屏/滚动重复渲染（实测翻车，见 pitfalls）。
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = "11";
    // 搜索(Ctrl+F)：命中高亮 + 概览标尺
    const search = new SearchAddon();
    searchRef.current = search;
    term.loadAddon(search);
    // URL 可点击：交给系统默认浏览器打开（复用 open_path：非 md 路径走 start）
    term.loadAddon(
      new WebLinksAddon((_e, uri) => {
        void invoke("open_path", { path: uri, base: "" }).catch(() => {});
      }),
    );
    fit.fit();
    term.writeln(
      `\x1b[90m${tr("交互式 Claude 终端（Ctrl+V 粘贴 · Ctrl+A 选中输入框 · Ctrl+C 复制选区/否则中断 · Shift+Enter 换行 · 右键复制或粘贴）")}\x1b[0m`,
    );

    let ptyId: string | null = null;
    let disposed = false;
    let hoverSeq = 0;
    let hoverPath = ""; // 鼠标正悬停着的图片/文档路径(右键菜单用)
    let hideTimer = 0;
    let disposeImg = () => {};
    const unlisteners: UnlistenFn[] = [];

    const doPaste = () => {
      // navigator.clipboard 在某些 WebView2 状态下会缺失/被拦（与小人黑底同类的运行时问题）——用 ?. 防同步抛错
      navigator.clipboard
        ?.readText?.()
        ?.then((t) => t && term.paste(t))
        .catch(() => {});
    };
    // 写剪贴板：优先 navigator.clipboard.writeText；它缺失/失败时（WebView2 偶发）回退老式 textarea+execCommand，
    // 最后把焦点还给终端。修「Ctrl+C 复制突然失效」。
    const writeClipboard = (text: string) => {
      const fallback = () => {
        try {
          const ta = document.createElement("textarea");
          ta.value = text;
          ta.style.position = "fixed";
          ta.style.top = "-1000px";
          ta.style.opacity = "0";
          document.body.appendChild(ta);
          ta.focus();
          ta.select();
          document.execCommand("copy");
          ta.remove();
        } catch {
          /* ignore */
        }
        try {
          term.focus();
        } catch {
          /* ignore */
        }
      };
      try {
        const p = navigator.clipboard?.writeText?.(text);
        if (p && typeof p.then === "function") p.then(() => {}, fallback);
        else fallback();
      } catch {
        fallback();
      }
    };
    const doCopy = () => {
      const sel = term.getSelection();
      if (sel) writeClipboard(sel);
    };
    // 贴图：剪贴板里若是图片，存成临时文件并把路径插入输入框（claude 用 Read 工具读图）。
    // 返回 true=确实贴了图；false=不是图片(交给文字粘贴)。
    // 图片粘贴：claude 在本内嵌 PTY 里无法靠 ^V 读系统剪贴板(实测无效，且它也不会把路径渲染成原生芯片)，
    // 所以我们：①存临时文件并把【路径写进 claude 输入】(它据此读图，功能可用)；
    //          ②在终端上方挂一个【我们自己的缩略图芯片】(可点击放大、可删除)，就是 IDE 那种预览。
    // 返回 true=已按图片处理。
    const tryPasteImage = async (): Promise<boolean> => {
      try {
        if (!navigator.clipboard?.read) return false;
        const items = await navigator.clipboard.read();
        for (const it of items) {
          const type = it.types.find((t) => t.startsWith("image/"));
          if (!type) continue;
          const blob = await it.getType(type);
          const bytes = new Uint8Array(await blob.arrayBuffer());
          let bin = "";
          const CH = 0x8000;
          for (let i = 0; i < bytes.length; i += CH)
            bin += String.fromCharCode(...bytes.subarray(i, i + CH));
          const ext =
            (type.split("/")[1] || "png").toLowerCase().replace("jpeg", "jpg").replace(/[^a-z0-9]/g, "") ||
            "png";
          const path = await invoke<string>("save_paste_image", { b64: btoa(bin), ext });
          const id = ptyIdRef.current;
          if (id && path) await invoke("pty_write", { id, data: path + " " });
          // 缩略图芯片：blob URL 直接显示，量取自然尺寸
          const url = URL.createObjectURL(blob);
          const dim = await imageSize(url);
          addChip({ url, name: baseName(path), w: dim.w, h: dim.h, path });
          return true;
        }
      } catch {
        /* 剪贴板不可读/非图片：忽略，走文字粘贴 */
      }
      return false;
    };

    // 把文件/文件夹路径写进 claude 输入框(它据此用 Read 读)；图片和 md/html 另挂芯片。
    const insertFiles = async (paths: string[]) => {
      const id = ptyIdRef.current;
      if (!id || !paths.length) return;
      await invoke("pty_write", { id, data: paths.map((p) => (/\s/.test(p) ? `"${p}"` : p)).join(" ") + " " });
      for (const path of paths) {
        if (DOC_RE.test(path)) addChip({ url: "", name: baseName(path), w: 0, h: 0, path });
        if (!IMG_RE.test(path)) continue;
        try {
          const url = await loadImageBlob(path, "");
          const dim = await imageSize(url);
          if (disposed) return URL.revokeObjectURL(url);
          addChip({ url, name: baseName(path), w: dim.w, h: dim.h, path });
        } catch {
          /* 缩略图出不来不影响已写入的路径 */
        }
      }
    };
    // 粘贴文件(资源管理器/飞书里复制的)：网页剪贴板 API 拿不到真实路径，由 Rust 读 CF_HDROP。
    // 返回 true=已处理(文件或图片)，false=交给文字粘贴。
    const pasteFilesOrImage = async (): Promise<boolean> => {
      const files = await invoke<string[]>("clipboard_files").catch(() => []);
      if (!files.length) return tryPasteImage();
      // 截图/聊天软件复制单张静态图时会同时给"位图+它自己的缓存文件"，缓存随时会被清 → 优先存我们自己的副本
      if (files.length === 1 && /\.(?:png|jpe?g|bmp|webp)$/i.test(files[0]!) && (await tryPasteImage())) return true;
      await insertFiles(files).catch(() => {});
      return true;
    };
    // 剪贴板是文件时，浏览器仍会触发一次 paste(实测类型只有 text/uri-list、内容为空) → 拦掉，别给 claude 发空粘贴。
    // 位图粘贴带一个 image.png，照旧放行。
    const onPasteCapture = (ev: ClipboardEvent) => {
      const cd = ev.clipboardData;
      if (!cd || cd.getData("text/plain")) return;
      if ([...cd.files].some((f) => f.type.startsWith("image/"))) return;
      ev.preventDefault();
      ev.stopPropagation();
    };
    host.addEventListener("paste", onPasteCapture, true);
    // 拖文件进终端 → 同样写入路径。坐标是物理像素。
    let unlistenDrop: UnlistenFn | undefined;
    void getCurrentWebview()
      .onDragDropEvent(({ payload: d }) => {
        if (!activeRef.current) return;
        if (d.type === "leave") return setDropOver(false);
        const r = host.getBoundingClientRect();
        const x = d.position.x / window.devicePixelRatio;
        const y = d.position.y / window.devicePixelRatio;
        const inside = r.width > 0 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
        if (d.type !== "drop") return setDropOver(inside);
        setDropOver(false);
        if (inside) {
          void insertFiles(d.paths).catch(() => {});
          term.focus();
        }
      })
      .then((un) => {
        if (disposed) un();
        else unlistenDrop = un;
      })
      .catch(() => {});

    // Ctrl+A："全选输入框"。TUI 没有真正的选区概念，这里在 xterm 层识别底部输入框
    // (❯/> 提示行 + 上下横线边框)并把框内文本选中——随后 Ctrl+C 即可复制。
    // 识别失败则把 ^A 原样交给 claude(光标回行首)。
    // 识别底部输入框区域(提示行 + 上下横线边框)，返回行列范围。Ctrl+A 全选与"删除/剪切选区"共用同一识别。
    const detectInputRegion = () => {
      const buf = term.buffer.active;
      const top = buf.viewportY;
      const texts: string[] = [];
      for (let r = 0; r < term.rows; r++) {
        texts.push(buf.getLine(top + r)?.translateToString(true) ?? "");
      }
      const isRule = (s: string) => {
        const t = s.trim();
        if (t.length < 8) return false;
        let n = 0;
        for (const ch of t) if ("─—═◇╌┄-".includes(ch)) n++;
        return n / t.length > 0.6;
      };
      let promptRow = -1;
      for (let r = term.rows - 1; r >= 0; r--) {
        const t = (texts[r] ?? "").trimStart();
        if (t.startsWith("❯") || t.startsWith(">")) {
          promptRow = r;
          break;
        }
      }
      if (promptRow < 0) return null;
      let topRule = -1;
      for (let r = promptRow - 1; r >= 0; r--)
        if (isRule(texts[r] ?? "")) {
          topRule = r;
          break;
        }
      let botRule = term.rows;
      for (let r = promptRow + 1; r < term.rows; r++)
        if (isRule(texts[r] ?? "")) {
          botRule = r;
          break;
        }
      // 输入框顶部滚出可视区时 topRule=-1，startRow 退到 0 行会把历史也选进去——夹到 promptRow
      const startRow = Math.max(topRule + 1, 0) <= promptRow ? topRule + 1 : promptRow;
      let endRow = Math.min(botRule - 1, term.rows - 1);
      while (endRow > promptRow && !(texts[endRow] ?? "").trim()) endRow--;
      const promptIdx = (texts[promptRow] ?? "").search(/[❯>]/); // 提示符前缀是 ASCII，索引==列号
      const startCol = startRow === promptRow ? promptIdx + 2 : 0;
      return { buf, top, startRow, endRow, promptRow, startCol };
    };

    // 量取"贴着输入框上方"应有的底部偏移(px)：从面板底到输入框顶的距离。识别不到则给个稳妥默认值。
    measureRef.current = (): number => {
      try {
        const reg = detectInputRegion();
        const host = hostRef.current;
        if (!reg || !host || !term.rows) return 64;
        const cellH = (host.clientHeight - 12) / term.rows; // 减去 terminal-host 上下 padding(6+6)
        const rowsBelowTop = term.rows - reg.startRow + 1; // +1：落在输入框顶部横杠的上方
        return Math.max(26, Math.round(rowsBelowTop * cellH) + 4);
      } catch {
        return 64;
      }
    };
    // 读输入框区域当前文本(逐行拼接，不加分隔符 → 折行的长路径也连续)，给"是否已发送"判断用。
    // 读不到输入框(滚到历史里/claude 全屏重绘)返回 null → 轮询不误清。
    inputTextRef.current = (): string | null => {
      try {
        const reg = detectInputRegion();
        if (!reg) return null;
        let s = "";
        for (let r = reg.startRow; r <= reg.endRow; r++) {
          s += reg.buf.getLine(reg.top + r)?.translateToString(true) ?? "";
        }
        return s.replace(/\s+/g, ""); // 折行会带缩进，把文件名从中间拆开 → 去空白再比对
      } catch {
        return null;
      }
    };

    const selectInputBox = (): boolean => {
      const reg = detectInputRegion();
      if (!reg) return false;
      // 行的"真实列宽"（去尾随空白）：中文等宽字符占 2 列，不能用字符串长度当列数，
      // 否则选区差几个字符（Ctrl+A 选不全的根因）。逐 cell 累计宽度。
      const lineColWidth = (row: number): number => {
        const line = reg.buf.getLine(reg.top + row);
        if (!line) return 0;
        let lastNonSpace = 0;
        let col = 0;
        while (col < line.length) {
          const cell = line.getCell(col);
          if (!cell) break;
          const w = cell.getWidth();
          if (w === 0) {
            col += 1;
            continue;
          }
          if ((cell.getChars() || " ").trim()) lastNonSpace = col + w;
          col += w;
        }
        return lastNonSpace;
      };
      const length = (reg.endRow - reg.startRow) * term.cols + lineColWidth(reg.endRow) - reg.startCol;
      if (length <= 0) return false;
      term.select(reg.startCol, reg.top + reg.startRow, length);
      return term.hasSelection();
    };

    // 删除/剪切输入框里的选区(框选或 Ctrl+A 后)。终端只是 claude 输入的"视图"，无法得知其光标位置，
    // 所以不做定点删除，而是"读出整段输入 → 剔掉选中的格子 → 清空整行重打剩余文本"。
    // 清空用 Ctrl+E 到末尾 + 足量退格(行首退格是空操作，多打无害，跨折行/换行也清得净)；
    // 重打走 term.paste(括号粘贴)，多行也不会误提交。单行/折行稳，多段落兜底。
    const editSelection = (cut: boolean): boolean => {
      if (!term.hasSelection()) return false;
      const reg = detectInputRegion();
      if (!reg) return false;
      const id = ptyIdRef.current;
      if (!id) return false;
      const pos = term.getSelectionPosition?.();
      if (!pos) return false;
      const sx1 = pos.start.x;
      const sy1 = pos.start.y;
      const sx2 = pos.end.x;
      const sy2 = pos.end.y; // end.x 为排他(最后一个选中格之后)
      const inSel = (absRow: number, col: number) =>
        (absRow > sy1 || (absRow === sy1 && col >= sx1)) && (absRow < sy2 || (absRow === sy2 && col < sx2));
      const cells: { ch: string; absRow: number; col: number }[] = [];
      for (let r = reg.startRow; r <= reg.endRow; r++) {
        const line = reg.buf.getLine(reg.top + r);
        if (!line) continue;
        let col = r === reg.startRow ? reg.startCol : 0;
        while (col < term.cols) {
          const cell = line.getCell(col);
          if (!cell) break;
          const w = cell.getWidth();
          if (w === 0) {
            col += 1;
            continue;
          }
          cells.push({ ch: cell.getChars() || " ", absRow: reg.top + r, col });
          col += w;
        }
      }
      while (cells.length && !(cells[cells.length - 1]?.ch ?? "").trim()) cells.pop(); // 去尾随空白(含光标块)
      if (!cells.length) return false;
      const sel = cells.filter((c) => inSel(c.absRow, c.col));
      if (!sel.length) return false;
      const remaining = cells
        .filter((c) => !inSel(c.absRow, c.col))
        .map((c) => c.ch)
        .join("");
      if (cut) writeClipboard(sel.map((c) => c.ch).join(""));
      let data = "\x05"; // Ctrl+E → 行尾
      const n = cells.length + (reg.endRow - reg.startRow) + 3; // 足量退格，行首多打无害
      for (let i = 0; i < n; i++) data += "\x7f";
      void invoke("pty_write", { id, data });
      term.clearSelection();
      if (remaining) window.setTimeout(() => term.paste(remaining), 0);
      return true;
    };

    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      // 用户「提交了一次任务」才算正式任务(完成红旗/桌面小人用)：以回车提交为准——
      // Shift+Enter=换行不算、方向键/滚动/Ctrl+F 等也不算。这样首次打开会话的预热输出(无用户回车)不会误判为任务完成。
      if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) typedRef.current = true;
      const ctrl = e.ctrlKey || e.metaKey;
      // Ctrl+F → 打开搜索条（专业 CLI 标配）
      if (ctrl && !e.shiftKey && (e.key === "f" || e.key === "F")) {
        e.preventDefault();
        setSearchOpen(true);
        window.setTimeout(() => searchInputRef.current?.select(), 0);
        return false;
      }
      // Ctrl + =/+ 放大、Ctrl + -/_ 缩小、Ctrl + 0 复位：终端字号缩放并持久化；
      // 同时拦掉 WebView2 的整页缩放(否则会把整个界面缩放，而不是终端字号)
      if (ctrl && !e.altKey && (e.key === "=" || e.key === "+" || e.key === "-" || e.key === "_" || e.key === "0")) {
        e.preventDefault();
        const cur = term.options.fontSize ?? 14;
        const next = clampFs(e.key === "0" ? 14 : e.key === "-" || e.key === "_" ? cur - 1 : cur + 1);
        if (next !== cur) {
          term.options.fontSize = next;
          try {
            localStorage.setItem(FS_KEY, String(next));
          } catch {
            /* ignore */
          }
          try {
            fit.fit();
          } catch {
            /* ignore */
          }
          ptySizeRef.current?.send(term.cols, term.rows);
          // 广播给设置滑杆 + 其它终端同步
          window.dispatchEvent(new CustomEvent("oblivionis-term-fontsize", { detail: next }));
        }
        return false;
      }
      // Ctrl+A → 选中输入框内容(可接 Ctrl+C 复制)；识别不到则放行 ^A(claude 里=光标回行首)
      if (ctrl && !e.shiftKey && (e.key === "a" || e.key === "A")) {
        e.preventDefault();
        if (selectInputBox()) return false;
        return true;
      }
      // Ctrl+V：先看是不是文件/图片(异步插路径)；文字则交给浏览器原生 paste 粘一次。return false 抑制 ^V。
      if (ctrl && !e.shiftKey && (e.key === "v" || e.key === "V")) {
        void pasteFilesOrImage();
        return false;
      }
      if (ctrl && !e.shiftKey && (e.key === "c" || e.key === "C")) {
        if (term.hasSelection()) {
          doCopy();
          term.clearSelection();
          return false;
        }
        return true;
      }
      if (ctrl && e.shiftKey && (e.key === "c" || e.key === "C")) {
        doCopy();
        return false;
      }
      // Ctrl+X：剪切输入框选区(复制 + 删除)；无选区或识别不到则放行
      if (ctrl && !e.shiftKey && (e.key === "x" || e.key === "X")) {
        if (term.hasSelection() && editSelection(true)) {
          e.preventDefault();
          return false;
        }
        return true;
      }
      // 其余 Ctrl+字母：WebView2 把 Ctrl+O/P/R/S/W/T/N… 当浏览器加速键吞掉，claude 永远收不到
      // (Ctrl+O 看历史、Ctrl+R 等都失灵)。终端就该把 Ctrl+字母当控制字符送给程序 → 这里自己算出
      // ^X 字节(A=^A=0x01 … O=^O=0x0f)直送 PTY，并 preventDefault 掐掉浏览器加速键。上面的
      // F/A/V/C/X 已各自 return，不会落到这里；Shift/Alt 组合也放行不动。
      if (ctrl && !e.shiftKey && !e.altKey && e.key.length === 1) {
        const code = e.key.toUpperCase().charCodeAt(0);
        if (code >= 65 && code <= 90) {
          e.preventDefault();
          const id = ptyIdRef.current;
          if (id) invoke("pty_write", { id, data: String.fromCharCode(code - 64) }).catch(() => {});
          return false;
        }
      }
      // Delete / Backspace：有选区时删除选区(否则放行给 claude 正常逐字符编辑)
      if (!ctrl && !e.altKey && (e.key === "Delete" || e.key === "Backspace")) {
        if (term.hasSelection() && editSelection(false)) {
          e.preventDefault();
          return false;
        }
        return true;
      }
      // Shift+Enter：直接送 ESC+CR —— 实测(pty_nl)单独这串字节 claude 会插入软换行、不提交。
      // 关键：必须 e.preventDefault() 拦掉这次 Enter 的浏览器默认动作，否则 xterm/textarea 会再补发一个
      // 裸 \r 把消息提交掉（实测 "\x1b\r\r" 就会：换行后立刻回车发出去）。return false 只挡 xterm 自身、挡不住默认动作。
      if (e.key === "Enter" && e.shiftKey) {
        e.preventDefault();
        const id = ptyIdRef.current;
        if (id) invoke("pty_write", { id, data: "\x1b\r" }).catch(() => {});
        return false;
      }
      // 普通回车=提交：路径已随消息发给 claude，缩略图芯片已完成使命 → 清空（仍放行回车给 claude）
      // 排除输入法组词中的回车(确认候选，不是提交)
      if (e.key === "Enter" && !e.shiftKey && !ctrl && !e.isComposing) {
        if (chipsRef.current.length) clearChipsRef.current();
        return true;
      }
      return true;
    });

    const onContextMenu = (ev: globalThis.MouseEvent) => {
      ev.preventDefault();
      if (term.hasSelection()) {
        doCopy();
        term.clearSelection();
        return;
      }
      // 正悬停在图片/文档路径上：右键是对这个文件操作，不是粘贴
      if (hoverPath) {
        const path = hoverPath;
        hideHover();
        openImgMenu(ev, path);
        return;
      }
      // 右键无选区：先试文件/图片，都不是再贴文字
      void pasteFilesOrImage().then((done) => {
        if (!done) doPaste();
      });
    };
    host.addEventListener("contextmenu", onContextMenu);
    // 右键全由我们处理(复制/粘贴/图片菜单)，不上报给 claude：新版 claude 开了鼠标跟踪，收到右键会自己再读一次
    // 剪贴板粘进去 → 文字贴出两份(还会迟到，混进后面的输入)
    const swallowRight = (ev: globalThis.MouseEvent) => {
      if (ev.button === 2) ev.stopPropagation();
    };
    host.addEventListener("mousedown", swallowRight, true);
    host.addEventListener("mouseup", swallowRight, true);

    // 输入法候选框兜底：xterm 用隐藏 textarea 贴光标处给 IME 定位，但只在光标移动/resize/
    // compositionstart 时同步；窗口失焦再回来时锚点可能陈旧 → Windows IME 拿不到光标坐标
    // 就退回屏幕右下角(xterm #5734 / WebView2Feedback #2241)。这里在重获焦点/可见、以及
    // IME 按键(keyCode 229, 先于 compositionstart)时强制重新锚定，并对激活终端重建焦点上下文。
    const syncImeAnchor = () => {
      try {
        (term as unknown as { _core?: { _syncTextArea?: () => void } })._core?._syncTextArea?.();
      } catch {
        /* 私有 API 变动则静默退化 */
      }
    };
    // 失焦/最小化回来后重新锚定 IME：blur/focus 一轮逼 Chromium 把光标矩形重发给系统输入法
    // （否则它退回屏幕角落，候选框跑到外面）。只在本终端激活、且没有别的输入框抢焦点时做，避免抢焦。
    const reanchorIme = () => {
      if (!activeRef.current) return;
      const ta = term.textarea;
      if (!ta) return;
      const ae = document.activeElement;
      if (ae && ae !== ta && ae !== document.body) return; // 别从 Inspector 等输入框抢焦点
      syncImeAnchor();
      ta.blur();
      ta.focus();
      syncImeAnchor();
    };
    // 重获焦点后焦点/布局/IME 上下文需要时间稳定 → 多打几拍兜住（单次 rAF 常常太早）
    // DOM focus / visibilitychange / Tauri onFocusChanged 三路信号在一次还原里会几乎同时到——合并成一轮，
    // 否则 3×3 次 blur/focus，每次都让 xterm 向 claude 发焦点序列([O[I)，逼它重绘好几遍。
    let focusBurstUntil = 0;
    const onWinFocus = () => {
      if (!activeRef.current) return;
      const now = performance.now();
      if (now < focusBurstUntil) return;
      focusBurstUntil = now + 400;
      requestAnimationFrame(reanchorIme);
      window.setTimeout(reanchorIme, 90);
      window.setTimeout(reanchorIme, 300);
    };
    const onVisibility = () => {
      if (!document.hidden) onWinFocus();
    };
    window.addEventListener("focus", onWinFocus);
    document.addEventListener("visibilitychange", onVisibility);
    // Tauri 窗口焦点事件：WebView2 在最小化/还原、跨窗口切换时 DOM 的 focus 不一定可靠，这条更稳
    let unlistenTauriFocus: UnlistenFn | undefined;
    void getCurrentWindow()
      .onFocusChanged(({ payload: focused }) => {
        if (focused) onWinFocus();
      })
      .then((un) => {
        if (disposed) un();
        else unlistenTauriFocus = un;
      })
      .catch(() => {});
    const onImeKeydown = (ev: KeyboardEvent) => {
      if (ev.keyCode === 229) syncImeAnchor();
    };
    term.textarea?.addEventListener("keydown", onImeKeydown, true);

    // 可点击路径：md/html 点击→内置的单文档窗口、图片→悬停出缩略图 / 点击在 App 内放大；两者右键都有菜单。
    // claude 不会往终端里"画"图，只打印图片路径(如截图对比 cow-compare.png)——在这层识别路径给预览，
    // 不依赖 Sixel/iTerm2 图片协议，也不怕 ConPTY 吞转义序列。
    // 目录没有扩展名、文件名可能带空格/中文 → 光靠正则认不出，盘符开头的交给 Rust 问文件系统(resolve_paths)。
    const FILE_RE = /\.(?:md|markdown|html?|png|jpe?g|gif|webp|bmp|svg)$/i;
    const ABS_RE = /(?<![A-Za-z])[A-Za-z]:[\\/]/g;
    const PATH_RE =
      // 两个后顾：盘符前不能紧跟字母(否则 https:// 的 "s:/" 被当盘符)、相对路径不能从 URL/路径中间起头
      /(?:(?<![A-Za-z])[A-Za-z]:[\\/][^\s"'`<>|*?]+?|(?<![\w:/\\.\-])\.{0,2}[\\/]?[\w.\-][\w.\-\\/]*?)\.(?:md|markdown|html?|png|jpe?g|gif|webp|bmp|svg)\b/gi;
    // 逐 cell 重建某行文本，并记录每个字符所在的终端列（正确处理中文等双宽字符）
    const lineCells = (y0: number): { text: string; colAt: number[] } | null => {
      const buf = term.buffer.active.getLine(y0);
      if (!buf) return null;
      let text = "";
      const colAt: number[] = [];
      for (let col = 0; col < buf.length; ) {
        const cell = buf.getCell(col);
        const w = cell ? cell.getWidth() : 1;
        if (!cell || w === 0) {
          col += 1;
          continue;
        }
        const s = cell.getChars() || " ";
        for (let k = 0; k < s.length; k++) colAt.push(col);
        text += s;
        col += w;
      }
      return { text, colAt };
    };
    // 把相邻两行拼起来找"跨行"的路径：claude(Ink) 自己按宽度硬折行，长路径会被拆成两行、第二行还带缩进。
    // 只在上一行几乎写满(末字符在右边缘附近)且末尾不是空白时才拼，避免把无关的两行误连。
    type Pos = { x: number; y: number };
    type Hit = { text: string; start: Pos; end: Pos; cross: boolean };
    type Joined = { text: string; pos: Pos[]; boundary: number };
    const join = (ys: number[]): Joined | null => {
      let text = "";
      const pos: Pos[] = [];
      let boundary = -1;
      for (let i = 0; i < ys.length; i++) {
        const lc = lineCells(ys[i]!);
        if (!lc) return null;
        let t = lc.text;
        let off = 0;
        if (i > 0) {
          const prevEnd = text.replace(/\s+$/, "");
          const lastCol = pos[prevEnd.length - 1]?.x ?? 0;
          if (!prevEnd || lastCol < term.cols - 14) return null; // 上一行没写满 → 不是折行
          text = prevEnd;
          pos.length = prevEnd.length;
          boundary = text.length;
          off = t.length - t.replace(/^\s+/, "").length; // 去掉续行缩进
          t = t.slice(off);
        }
        for (let k = 0; k < t.length; k++) pos.push({ x: (lc.colAt[k + off] ?? 0) + 1, y: ys[i]! + 1 });
        text += t;
      }
      return { text, pos, boundary };
    };
    const toHit = (j: Joined, s0: number, len: number): Hit => ({
      text: j.text.slice(s0, s0 + len),
      start: j.pos[s0]!,
      end: j.pos[s0 + len - 1]!,
      cross: j.boundary > 0 && s0 < j.boundary && s0 + len > j.boundary,
    });
    const regexHits = (j: Joined): Hit[] => [...j.text.matchAll(PATH_RE)].map((m) => toHit(j, m.index, m[0].length));
    // 盘符起头的片段 → 磁盘上真实存在的部分。短时缓存：鼠标在几行间来回移动时不反复问
    type Found = { len: number; dir: boolean } | null;
    const foundCache = new Map<string, { at: number; r: Found }>();
    const absTails = (j: Joined) => [...j.text.matchAll(ABS_RE)].map((m) => ({ at: m.index, tail: j.text.slice(m.index).trimEnd() }));
    const resolveTails = async (tails: string[]) => {
      const now = performance.now();
      const need = [...new Set(tails)].filter((t) => !(now - (foundCache.get(t)?.at ?? -1e9) < 3000));
      if (!need.length) return;
      // 掉线的网络盘可能卡很久 → 1.5s 没结果就当没有，别拖住同一行的其它链接
      const out = await Promise.race([
        invoke<Found[]>("resolve_paths", { texts: need }).catch(() => null),
        new Promise<null>((r) => window.setTimeout(() => r(null), 1500)),
      ]);
      if (foundCache.size > 300) foundCache.clear();
      need.forEach((t, i) => foundCache.set(t, { at: now, r: out?.[i] ?? null }));
    };
    const diskHits = (j: Joined): Hit[] =>
      absTails(j).flatMap(({ at, tail }) => {
        const r = foundCache.get(tail)?.r;
        return r && (r.dir || FILE_RE.test(tail.slice(0, r.len))) ? [toHit(j, at, r.len)] : [];
      });
    // 只留最近一张：几十 MB 的 GIF 不能攒着；悬停后紧接着点击时直接复用，不重读。
    let lastImg: { path: string; url: string; at: number } | null = null;
    let loading: { path: string; p: Promise<string> } | null = null; // 同一张正在读 → 等它，不重复读
    const loadImg = (path: string): Promise<string> => {
      if (loading?.path === path) return loading.p;
      if (lastImg?.path === path && performance.now() - lastImg.at < 15000) return Promise.resolve(lastImg.url);
      const p = loadImageBlob(path, info.cwd || "")
        .then((url) => {
          const old = lastImg;
          lastImg = { path, url, at: performance.now() };
          if (old) window.setTimeout(() => URL.revokeObjectURL(old.url), 3000);
          return url;
        })
        .finally(() => {
          if (loading?.p === p) loading = null;
        });
      loading = { path, p };
      return p;
    };
    const hideHover = () => {
      window.clearTimeout(hideTimer);
      hoverSeq++;
      hoverPath = "";
      setHoverImg(null);
    };
    disposeImg = () => {
      window.clearTimeout(hideTimer);
      if (lastImg) URL.revokeObjectURL(lastImg.url);
    };
    const makeLink = (h: Hit): ILink => {
      const path = h.text;
      const isImg = IMG_RE.test(path);
      const isDoc = DOC_RE.test(path);
      const fail = (e: unknown) => setTip({ text: `${baseName(path) || path}：${String(e)}`, bad: true });
      return {
        range: { start: h.start, end: h.end },
        text: path,
        activate: (ev: MouseEvent) => {
          if (ev.button !== 0) return; // xterm 对任何键抬起都会激活；右键留给复制/粘贴
          if (isImg) {
            void loadImg(path)
              .then((url) => {
                hideHover();
                setZoomChip({ url, name: baseName(path), w: 0, h: 0, path });
              })
              .catch(fail);
          } else if (isDoc) {
            openDocWindow(path, info.cwd || "").catch(fail);
          } else {
            void invoke("open_path", { path, base: info.cwd || "" }).catch(fail);
          }
        },
        hover: isImg || isDoc
          ? (ev: MouseEvent) => {
              // claude 每重绘一帧(动画/吐字)，xterm 都会对鼠标下的链接先 leave 再 hover。
              // 同一张图就当没离开过，否则大图永远等不到读完、缩略图还会狂闪
              window.clearTimeout(hideTimer);
              if (hoverPath === path) return;
              const seq = ++hoverSeq;
              const x = ev.clientX;
              const y = ev.clientY;
              hoverPath = path;
              if (isDoc) return setHoverImg(null);
              const slow = window.setTimeout(() => seq === hoverSeq && setHoverImg({ url: "", x, y }), 250);
              void loadImg(path)
                .then((url) => seq === hoverSeq && setHoverImg({ url, x, y }))
                .catch((e) => seq === hoverSeq && setHoverImg({ url: "", x, y, err: String(e) }))
                .finally(() => window.clearTimeout(slow));
            }
          : undefined,
        leave: isImg || isDoc
          ? () => {
              window.clearTimeout(hideTimer);
              hideTimer = window.setTimeout(hideHover, 120);
            }
          : undefined,
      };
    };
    const overlaps = (a: Hit, b: Hit) => {
      const v = (p: Pos) => p.y * 10000 + p.x;
      return v(a.start) <= v(b.end) && v(a.end) >= v(b.start);
    };
    let linkSeq = 0;
    term.registerLinkProvider({
      provideLinks(line: number, callback: (links: ILink[] | undefined) => void) {
        const y0 = line - 1;
        const seq = ++linkSeq;
        const one = join([y0]);
        // 跨行的路径：本行是前半截(与下一行拼) / 本行是后半截(与上一行拼)
        const two = [join([y0, y0 + 1]), y0 > 0 ? join([y0 - 1, y0]) : null].filter((j): j is Joined => !!j);
        const finish = () => {
          // 优先级：跨行 > 本行，磁盘确认过的 > 正则猜的；重叠的只留先到的。
          // (后半截 `\cow-compare.png` 自己也像个相对路径，若留着，鼠标在第二行命中的是读不到文件的假链接)
          const cands = [
            ...two.flatMap((j) => diskHits(j).filter((h) => h.cross)),
            ...two.flatMap((j) => regexHits(j).filter((h) => h.cross)),
            ...(one ? [...diskHits(one), ...regexHits(one)] : []),
          ];
          const kept: Hit[] = [];
          for (const h of cands) if (!kept.some((k) => overlaps(k, h))) kept.push(h);
          callback(kept.length ? kept.map(makeLink) : undefined);
        };
        const tails = [...(one ? [one] : []), ...two].flatMap((j) => absTails(j).map((t) => t.tail));
        if (!tails.length) return finish();
        // 鼠标已移到别的行(又问了一次)就不回了，免得把旧行的链接塞给新行
        void resolveTails(tails).then(() => seq === linkSeq && !disposed && finish());
      },
    });

    // 输出活动 → running：有数据就标记运行中，停 700ms 判定空闲（只在状态翻转时上报）。
    // ⚠️ 只算"AI 在执行"的输出：用户打字时终端会把每个按键回显成输出，那不算运行——
    // 用"距上次用户输入的时间"区分：紧跟输入(<320ms)的输出=回显，跳过；否则=AI 在吐。
    let lastInputAt = 0;
    let taskActive = false; // 本轮运行是否算"用户发起的正式任务"
    const reportActive = (v: boolean) => {
      if (actReportRef.current === v) return;
      actReportRef.current = v;
      onActivityRef.current?.(v);
      if (!v && taskActive) {
        // 一次正式任务跑完(running→idle) → 上报，让侧栏插旗
        taskActive = false;
        onTaskDoneRef.current?.();
      }
    };
    const bumpActivity = () => {
      if (performance.now() - lastInputAt < 320) return; // 这波输出是用户打字的回显，不刷光
      if (typedRef.current) taskActive = true; // 用户按过键 → 这波 AI 输出算正式任务（启动噪音不会，因还没按键）
      reportActive(true);
      if (actTimerRef.current) window.clearTimeout(actTimerRef.current);
      actTimerRef.current = window.setTimeout(() => reportActive(false), 700);
    };

    (async () => {
      // 关键：pty_open 返回前 ptyId 还是 null，而 --resume 时 claude 一启动就猛吐历史。
      // 这些早到的输出先缓存，拿到 ptyId 后再回放，否则历史会被直接丢弃（=终端只剩头部那行）。
      const earlyBuffer: { id: string; data: string }[] = [];
      let exited = false;
      let openFailed = false; // pty_open 失败后别再缓存别的终端的输出(否则 earlyBuffer 无限增长)
      unlisteners.push(
        await listen<{ id: string; data: string }>("pty-data", (e) => {
          if (ptyId === null) {
            if (!openFailed) earlyBuffer.push(e.payload);
            return;
          }
          if (e.payload.id === ptyId) {
            term.write(e.payload.data);
            bumpActivity();
          }
        }),
      );
      unlisteners.push(
        await listen<{ id: string }>("pty-exit", (e) => {
          // ptyId 已知就按 id 匹配；还没拿到 id 就退出=秒退，也照样提示
          if ((ptyId === null && !openFailed) || e.payload.id === ptyId) {
            exited = true;
            reportActive(false);
            term.writeln(`\r\n\x1b[90m${tr("[进程已退出]")}\x1b[0m`);
          }
        }),
      );
      if (disposed) return;
      try {
        // 等两帧让布局先稳定，再量取真实尺寸——刚挂载瞬间 fit() 量到的常是偏小的中间值
        await new Promise<void>((r) =>
          requestAnimationFrame(() => requestAnimationFrame(() => r())),
        );
        if (disposed) return;
        try {
          fit.fit();
        } catch {
          /* ignore */
        }
        const openedCols = term.cols;
        const openedRows = term.rows;
        ptyId = await invoke<string>("pty_open", {
          cwd: info.cwd || ".",
          bin: info.bin || "claude",
          sid: info.sid || "",
          forkFrom: info.forkFrom || null,
          cols: openedCols,
          rows: openedRows,
          voiceLang: info.voice || null,
        });
        ptyIdRef.current = ptyId;
        ptySizeRef.current?.seed(openedCols, openedRows);
        // 回放拿到 id 之前缓存的输出（--resume 的历史就在这一批里）
        if (!exited) {
          for (const p of earlyBuffer) if (p.id === ptyId) term.write(p.data);
        }
        earlyBuffer.length = 0;
        // 补发竞态期间丢失的尺寸：pty_open 进行中 ResizeObserver 触发的 onResize 会因 ptyId===null
        // 跳过 pty_resize，claude 就一直按打开时的旧列数渲染(输入框画在 2/3 宽度处)。这里对账一次。
        ptySizeRef.current?.send(term.cols, term.rows);
      } catch (err) {
        openFailed = true;
        earlyBuffer.length = 0;
        term.writeln(`\r\n\x1b[31m打开终端失败: ${String(err)}\x1b[0m`);
      }
    })();

    const inputDisp = term.onData((data) => {
      // onData 含 xterm 对程序查询的自动应答，不能用来判定"用户用过"(那个交给真键盘事件 typedRef)；
      // 但拿来做回显时间窗仍可：紧随其后的输出当回显、不刷光。
      lastInputAt = performance.now();
      if (!/^\x1b\[/.test(data)) userInputAtRef.current = lastInputAt; // 排除焦点/鼠标/终端应答等自动序列
      if (ptyId) invoke("pty_write", { id: ptyId, data }).catch(() => {});
    });
    // 给 PTY 发 resize 的唯一入口：尺寸没变就不发（防冗余重绘）。
    // ⚠️ 不要在这里 term.clear()：曾试图用"清旧缓冲迎接 ConPTY 重放"消除缩放后历史重复，
    // 结果重放并不包含完整历史 → scrollback 被清空、无法滚动（实测翻车）。
    // 缩放后历史重复一份是 ConPTY/Ink 的固有行为，防抖已把 N 份降为 1 份，先接受。
    const lastPty = { cols: 0, rows: 0 };
    const sendPtyResize = (cols: number, rows: number) => {
      const id = ptyIdRef.current;
      if (!id) return;
      if (cols === lastPty.cols && rows === lastPty.rows) return;
      lastPty.cols = cols;
      lastPty.rows = rows;
      invoke("pty_resize", { id, cols, rows }).catch(() => {});
    };
    ptySizeRef.current = { send: sendPtyResize, seed: (c: number, r: number) => ((lastPty.cols = c), (lastPty.rows = r)) };

    // resize 防抖：拖动窗口时 ResizeObserver 每帧触发，若每次都通知 PTY，claude 会整屏重绘
    // 几十次。本地 fit 即时做(视觉跟手)，pty_resize 在拖动停止 250ms 后只发最后一次。
    // ⚠️ 尺寸没变就别 fit：浮窗/合成层引起的 RO 回调若每次都 fit，会和布局形成自反馈环 → 终端一直抖。
    let resizeTimer: number | undefined;
    let lastFitW = 0;
    let lastFitH = 0;
    const onResize = () => {
      const w = host.clientWidth;
      const h = host.clientHeight;
      // 隐藏(display:none)时容器为 0 尺寸——别 fit/resize，否则会把 PTY 缩成极小、切回来时 claude TUI 错乱重影
      if (!w || !h) return;
      if (w === lastFitW && h === lastFitH) return; // 宿主尺寸没真的变 → 不 fit，断开抖动环
      lastFitW = w;
      lastFitH = h;
      try {
        fit.fit();
      } catch {
        /* ignore */
      }
      if (resizeTimer !== undefined) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        resizeTimer = undefined;
        if (host.clientWidth && host.clientHeight) sendPtyResize(term.cols, term.rows);
      }, 250);
    };
    window.addEventListener("resize", onResize);
    // 设置界面滑杆/其它终端改字号 → 本终端实时跟随(与 Ctrl+/- 共用同一存档)
    const onExtFontSize = (ev: Event) => {
      const n = clampFs(Number((ev as CustomEvent).detail));
      if (!Number.isFinite(n) || n === (term.options.fontSize ?? 14)) return;
      term.options.fontSize = n;
      try {
        fit.fit();
      } catch {
        /* ignore */
      }
      ptySizeRef.current?.send(term.cols, term.rows);
    };
    window.addEventListener("oblivionis-term-fontsize", onExtFontSize);
    // RO 回调放进 rAF 并合并，避免 "ResizeObserver loop" 与同帧多次 fit
    let roPending = false;
    const ro = new ResizeObserver(() => {
      if (roPending) return;
      roPending = true;
      requestAnimationFrame(() => {
        roPending = false;
        onResize();
      });
    });
    ro.observe(host);

    // 只有真正卸载(从父组件移除=显式关闭)才会跑到这里：关 PTY + 销毁
    return () => {
      disposed = true;
      if (resizeTimer !== undefined) window.clearTimeout(resizeTimer);
      if (actTimerRef.current) window.clearTimeout(actTimerRef.current);
      onActivityRef.current?.(false);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("oblivionis-term-fontsize", onExtFontSize);
      window.removeEventListener("focus", onWinFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      unlistenTauriFocus?.();
      unlistenDrop?.();
      host.removeEventListener("paste", onPasteCapture, true);
      disposeImg();
      term.textarea?.removeEventListener("keydown", onImeKeydown, true);
      host.removeEventListener("contextmenu", onContextMenu);
      host.removeEventListener("mousedown", swallowRight, true);
      host.removeEventListener("mouseup", swallowRight, true);
      try {
        ro.disconnect();
      } catch {
        /* ignore */
      }
      try {
        inputDisp.dispose();
      } catch {
        /* ignore */
      }
      unlisteners.forEach((u) => {
        try {
          u();
        } catch {
          /* ignore */
        }
      });
      if (ptyId) invoke("pty_close", { id: ptyId }).catch(() => {});
      try {
        // 销毁当前渲染器（可能已被 reloadWebgl 换过，以 ref 为准）
        (webglRef.current ?? webgl)?.dispose();
      } catch {
        /* ignore */
      }
      webgl = null;
      webglRef.current = null;
      try {
        term.dispose();
      } catch {
        /* ignore */
      }
    };
    // 故意空依赖：终端只创建一次，cwd/sid 在首次打开时定型（运行中的会话）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 语音热键（App 的全局热键 → 这里）：控制器看着终端画面决定发什么键（见 voice.ts）。
  // 直接写 PTY，不经键盘 → App 在后台/最小化、终端没聚焦也照样生效。
  useEffect(() => {
    const ctl = createVoiceController({
      read: () => (termRef.current ? readPrompt(termRef.current) : { kind: "none", text: "", rec: false, around: "" }),
      send: (data) => {
        const id = ptyIdRef.current;
        if (id) void invoke("pty_write", { id, data }).catch(() => {});
      },
      lastUserInput: () => userInputAtRef.current,
      onStatus: (status) => {
        // 发出了一条消息：算"用户发起的正式任务"，跑完照样插完成小旗
        if (status === "processing") typedRef.current = true;
        window.dispatchEvent(new CustomEvent(VOICE_STATUS_EVENT, { detail: { nodeId: info.nodeId, status } }));
      },
    });
    const on = (e: Event) => {
      const d = (e as CustomEvent<VoiceEventDetail>).detail;
      if (!d || d.nodeId !== info.nodeId) return;
      if (d.phase === "start") ctl.start();
      else ctl.stop();
    };
    window.addEventListener(VOICE_EVENT, on);
    return () => {
      window.removeEventListener(VOICE_EVENT, on);
      ctl.dispose();
    };
  }, [info.nodeId]);

  // 重载 WebGL 渲染器：dispose 旧的 + 新建一个。锁定的 xterm/webgl beta 里，单改 options.theme
  // 不会让 WebGL 整屏按新主题重画(底色/已绘内容还是旧的)，重载渲染器才彻底生效——等价于"重开终端"。
  const reloadWebgl = () => {
    const t = termRef.current;
    if (!t) return;
    try {
      webglRef.current?.dispose();
    } catch {
      /* ignore */
    }
    webglRef.current = null;
    try {
      const wgl = new WebglAddon({ customGlyphs: false });
      wgl.onContextLoss(() => {
        try {
          wgl.dispose();
        } catch {
          /* ignore */
        }
        webglRef.current = null;
        themeDirtyRef.current = true; // 同上：下次可见时重建
      });
      t.loadAddon(wgl);
      webglRef.current = wgl;
    } catch {
      webglRef.current = null; // WebGL 不可用 → DOM 渲染器(options.theme 已直接生效)
    }
    try {
      t.refresh(0, t.rows - 1);
    } catch {
      /* ignore */
    }
  };

  // 切换深/浅主题：替换 xterm 配色 + 重载渲染器整屏重画。
  // ⚠️ 对【隐藏(display:none，0 尺寸)】的终端不能重载(会花屏)——只更新 theme 并记"脏"，
  // 等它变可见时(下面的可见 effect)再重载。
  const themeDirtyRef = useRef(false);
  useEffect(() => {
    const t = termRef.current;
    if (!t) return;
    t.options.theme = termTheme(theme);
    if (active) {
      reloadWebgl();
      themeDirtyRef.current = false;
    } else {
      themeDirtyRef.current = true;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [theme]);

  // 变为可见时：等布局稳定后重新拟合尺寸并重绘缓冲。
  // 注意：绝不做"resize 抖动"去逼 claude 重排——每次重排都会在 scrollback 留残行，
  // 快速左右切换时残行叠加=错乱。真正的根因(零尺寸 resize、WebGL 图集损坏)已分别由
  // onResize 的零尺寸守卫和 xterm 上游修复(#5883)解决；这里只需 fit + 重绘 + 聚焦。
  // 只有尺寸真的变了(比如切走期间拖动了面板宽度)才通知 PTY。
  useEffect(() => {
    if (!active) return;
    const id = window.setTimeout(() => {
      const t = termRef.current;
      const f = fitRef.current;
      const h = hostRef.current;
      if (!t || !f || !h || !h.clientWidth || !h.clientHeight) return;
      try {
        f.fit();
      } catch {
        /* ignore */
      }
      // 统一入口：尺寸真变了才会发(内部比对)，且发前清缓冲迎接 ConPTY 重放
      ptySizeRef.current?.send(t.cols, t.rows);
      // 隐藏期间切过主题(themeDirty)：此刻可见了，重载渲染器整屏按新主题重画(避免残留旧色/花屏)
      if (themeDirtyRef.current) {
        themeDirtyRef.current = false;
        reloadWebgl();
      } else {
        try {
          t.refresh(0, t.rows - 1);
        } catch {
          /* ignore */
        }
      }
      t.focus();
    }, 30);
    return () => window.clearTimeout(id);
  }, [active]);

  // 手动「重绘」：一次性高度抖动(行数-1→恢复)逼 claude 整屏重画，清掉直播输出时偶发的叠印残影。
  // 用高度而非宽度：高度变化不触发长行重折行。自动抖动禁止(见 pitfalls C3/C9)。
  useEffect(() => {
    if (!active || repaintTick === 0) return;
    const t = termRef.current;
    const ps = ptySizeRef.current;
    if (!t || !ps) return;
    ps.send(t.cols, Math.max(2, t.rows - 1));
    window.setTimeout(() => ps.send(t.cols, t.rows), 120);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repaintTick]);

  const doSearch = (text: string, dir: "next" | "prev" = "next") => {
    const s = searchRef.current;
    if (!s) return;
    if (!text) {
      s.clearDecorations();
      return;
    }
    const opts = { decorations: SEARCH_DECORATIONS, incremental: dir === "next" };
    if (dir === "next") s.findNext(text, opts);
    else s.findPrevious(text, { decorations: SEARCH_DECORATIONS });
  };
  const closeSearch = () => {
    setSearchOpen(false);
    setSearchText("");
    try {
      searchRef.current?.clearDecorations();
    } catch {
      /* ignore */
    }
    termRef.current?.focus();
  };

  return (
    <div className="term-view" style={{ display: active ? "flex" : "none" }}>
      {/* 信息栏不再重复页签上的会话名，只显示「工作目录」(页签里没有)+会话短 id */}
      <div className="term-info">
        <span className="ti-cwd-icon" aria-hidden>
          📁
        </span>
        <span className="ti-cwd" title={info.cwd}>
          {info.cwd || tr("(默认目录)")}
        </span>
        {info.sid && (
          <span className="ti-sid" title={tr("会话 {0}", info.sid)}>
            {info.sid.slice(0, 8)}
          </span>
        )}
      </div>
      {searchOpen && (
        <div className="term-search">
          <input
            ref={searchInputRef}
            value={searchText}
            placeholder={tr("搜索终端内容…  Enter=下一个  Shift+Enter=上一个  Esc=关闭")}
            onChange={(e) => {
              setSearchText(e.target.value);
              doSearch(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") doSearch(searchText, e.shiftKey ? "prev" : "next");
              else if (e.key === "Escape") closeSearch();
            }}
            autoFocus
          />
          <button title={tr("上一个 (Shift+Enter)")} onClick={() => doSearch(searchText, "prev")}>
            ↑
          </button>
          <button title={tr("下一个 (Enter)")} onClick={() => doSearch(searchText, "next")}>
            ↓
          </button>
          <button title={tr("关闭 (Esc)")} onClick={closeSearch}>
            ×
          </button>
        </div>
      )}
      <div className={`terminal-host${dropOver ? " drop-over" : ""}`} ref={hostRef} />
      {imgChips.length > 0 && (
        <div className="term-img-chips" style={{ bottom: chipBottom }}>
          {imgChips.map((c, i) => (
            <button
              className="term-img-chip"
              key={i}
              title={c.url ? `${c.name}  ${c.w}×${c.h} · ${tr("点击放大")}` : `${c.path} · ${tr("点击查看")}`}
              style={c.url ? undefined : { cursor: "pointer" }}
              onClick={() => (c.url ? setZoomChip(c) : openDoc(c.path))}
              onContextMenu={(e) => openImgMenu(e, c.path)}
            >
              {c.url ? <img src={c.url} alt="" /> : <span className="tic-doc">{/\.html?$/i.test(c.path) ? "🌐" : "📄"}</span>}
              <span className="tic-meta">
                <span className="tic-name">{c.name}</span>
                <span className="tic-dim">
                  {c.url ? `${c.w}×${c.h}` : `${/\.html?$/i.test(c.path) ? "HTML" : "MD"} · ${tr("点击查看")}`}
                </span>
              </span>
              <span
                className="tic-x"
                title={tr("移除预览（不影响已粘进输入的路径）")}
                onClick={(e) => {
                  e.stopPropagation();
                  removeChip(i);
                }}
              >
                ×
              </span>
            </button>
          ))}
        </div>
      )}
      {hoverImg && (
        <div
          className="term-img-hover"
          style={{
            left: Math.min(hoverImg.x + 14, window.innerWidth - 340),
            top: hoverImg.y + 260 > window.innerHeight ? Math.max(8, hoverImg.y - 260) : hoverImg.y + 18,
          }}
        >
          {hoverImg.url && <img src={hoverImg.url} alt="" />}
          <span>
            {hoverImg.err
              ? tr("图片打不开：") + hoverImg.err
              : hoverImg.url
                ? tr("点击放大 · 右键复制")
                : tr("加载中…")}
          </span>
        </div>
      )}
      {zoomChip && (
        <div
          className="term-img-zoom"
          onClick={() => setZoomChip(null)}
          onContextMenu={(e) => openImgMenu(e, zoomChip.path)}
          title={tr("点击任意处关闭 · 右键复制")}
        >
          <img src={zoomChip.url} alt={zoomChip.name} />
        </div>
      )}
      {imgMenu && (
        <div
          className="ctx-backdrop"
          onClick={() => setImgMenu(null)}
          onContextMenu={(e) => {
            e.preventDefault();
            setImgMenu(null);
          }}
        >
          <div className="ctx-menu" style={{ left: imgMenu.x, top: imgMenu.y }} onClick={(e) => e.stopPropagation()}>
            {DOC_RE.test(imgMenu.path) && (
              <button
                className="ctx-item"
                onClick={() => {
                  setImgMenu(null);
                  openDoc(imgMenu.path);
                }}
              >
                {tr("单独窗口打开")}
              </button>
            )}
            <button className="ctx-item" onClick={() => runImgMenu("copy_file")}>
              {DOC_RE.test(imgMenu.path) ? tr("复制文件") : /\.gif$/i.test(imgMenu.path) ? tr("复制 GIF") : tr("复制图片")}
            </button>
            <button className="ctx-item" onClick={() => runImgMenu("open_path")}>
              {tr("用默认程序打开")}
            </button>
            <button className="ctx-item" onClick={() => runImgMenu("reveal_path")}>
              {tr("在文件夹中显示")}
            </button>
          </div>
        </div>
      )}
      {tip && (
        <div className={`term-tip${tip.bad ? " bad" : ""}`} onClick={() => setTip(null)}>
          {tip.text}
        </div>
      )}
    </div>
  );
}

/**
 * 多终端容器：保活所有已打开的终端（隐藏非激活的），顶部一排标签切换/关闭。
 */
export function TerminalsHost({
  terminals,
  activeId,
  theme,
  onActivate,
  onClose,
  onReorder,
  onActivity,
  onTaskDone,
}: {
  terminals: TermInfo[];
  activeId: string | null;
  theme: "dark" | "light";
  onActivate: (nodeId: string) => void;
  onClose: (nodeId: string) => void;
  /** 拖动页签改变顺序：把 dragId 放到 dropId 的位置 */
  onReorder?: (dragId: string, dropId: string, after: boolean) => void;
  /** 某终端运行/空闲变化 → 上抛给 App 驱动侧栏扫光 */
  onActivity?: (nodeId: string, running: boolean) => void;
  /** 某终端一次正式任务跑完 → 上抛给 App 插完成红旗 */
  onTaskDone?: (nodeId: string) => void;
}) {
  const tr = useT();
  // 手动重绘信号：点按钮 +1，当前激活的终端做一次高度抖动让 claude 整屏重画
  const [repaintTick, setRepaintTick] = useState(0);
  // 各终端是否正在运行（输出活动），用于给标签页加扫光
  const [running, setRunning] = useState<Record<string, boolean>>({});
  // 页签拖拽排序（指针拖拽，比 HTML5 draggable 在 WebView2 里稳；横向，插入竖线）
  const { dragId, dropClass, itemProps } = usePointerReorder(onReorder, "horizontal");
  if (!inTauri()) return <div className="panel-empty">{tr("真实终端仅在桌面应用中可用（浏览器开发版不支持）。")}</div>;
  if (terminals.length === 0)
    return (
      <div className="panel-empty">
        {tr("双击画布上的「Claude 会话」节点打开终端。多个终端会同时保活，切换/切标签都不会关闭。")}
      </div>
    );
  return (
    <div className="terms-wrap">
      <div className="term-tabs">
        {terminals.map((t) => (
          <div
            key={t.nodeId}
            className={`term-tab ${t.nodeId === activeId ? "on" : ""} ${running[t.nodeId] ? "term-busy" : ""} ${
              dragId === t.nodeId ? "dragging" : ""
            } ${dropClass(t.nodeId)}`}
            title={t.cwd || t.nodeId}
            {...itemProps(t.nodeId, () => onActivate(t.nodeId))}
          >
            <span className="term-tab-label">{t.label}</span>
            <button
              className="term-tab-x"
              data-noreorder
              title={tr("关闭此终端")}
              onClick={(e) => {
                e.stopPropagation();
                onClose(t.nodeId);
              }}
            >
              ×
            </button>
          </div>
        ))}
        <button
          className="term-repaint"
          title={tr("重绘当前终端（清理偶发的叠印残影）")}
          onClick={() => setRepaintTick((n) => n + 1)}
        >
          ⟳
        </button>
      </div>
      <div className="terms-body">
        {terminals.map((t) => (
          <TerminalView
            key={t.nodeId}
            info={t}
            active={t.nodeId === activeId}
            repaintTick={t.nodeId === activeId ? repaintTick : 0}
            theme={theme}
            onActivity={(r) => {
              setRunning((m) => (m[t.nodeId] === r ? m : { ...m, [t.nodeId]: r }));
              onActivity?.(t.nodeId, r);
            }}
            onTaskDone={() => onTaskDone?.(t.nodeId)}
          />
        ))}
      </div>
    </div>
  );
}
