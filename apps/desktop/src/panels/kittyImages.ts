/*
 * 终端内联图片：Kitty 图形协议的「Unicode 占位符」模式（claude 读图时画的缩略图就用它）。
 *
 * claude（CLAUDE_CODE_FORCE_TERMINAL_IMAGES=1）读图后会输出：
 *   1) APC 传图：ESC _G a=T,U=1,q=2,f=100,i=<id>,c=8,r=3,p=1;<base64 PNG> ESC \
 *   2) 一块 c×r 的占位格：每格 = U+10EEEE + 行号变音符 + 列号变音符，前景真彩色 = 图片 id
 * xterm 官方 addon-image 不支持占位符模式，这里自己补：
 *   - APC 处理器按 id 存图（只存 data URL，不解码）
 *   - 每帧(rAF 合并)扫描可视区里的占位格，按「id + 左上角」归成一个个放置块，
 *     在 .xterm-screen 上叠一层绝对定位的 <img> 盖住这些格子。
 * 无状态地从屏幕内容推导位置 → claude 重绘/滚动/缩放都自然跟随，不用追踪光标。
 * 只对占位格那一小块盖不透明底（盖住占位字形的方框），绝不铺满 screen（见 pitfalls C7b）。
 *
 * 系统自带 ConPTY 会吞掉 APC（图片数据到不了这里），所以要配合随包的新版 ConPTY（lib.rs conpty_decide）。
 */
import type { IDisposable, Terminal } from "@xterm/xterm";

/** 设置「终端内显示图片」的 localStorage 键；"0"=关(回退系统 ConPTY)，其他=开。 */
export const TERM_IMAGES_KEY = "oblivionis-term-images";

const PLACEHOLDER = 0x10eeee;
// kitty rowcolumn-diacritics.txt 前若干项：第 n 项代表行/列号 n。claude 缩略图只用到 8 列 3 行。
const DIACRITICS = [
  0x0305, 0x030d, 0x030e, 0x0310, 0x0312, 0x033d, 0x033e, 0x033f, 0x0346, 0x034a, 0x034b, 0x034c, 0x0350, 0x0351,
  0x0352, 0x0357, 0x035b, 0x0363, 0x0364, 0x0365, 0x0366, 0x0367, 0x0368, 0x0369, 0x036a, 0x036b, 0x036c, 0x036d,
  0x036e, 0x036f, 0x0483, 0x0484, 0x0485, 0x0486, 0x0487, 0x0592, 0x0593, 0x0594, 0x0595, 0x0597, 0x0598, 0x0599,
  0x059c, 0x059d, 0x059e, 0x059f, 0x05a0, 0x05a1, 0x05a8, 0x05a9, 0x05ab, 0x05ac, 0x05af, 0x05c4,
];
const DIA_INDEX = new Map(DIACRITICS.map((cp, i) => [cp, i]));
const MAX_IMAGES = 64;
const MAX_CELLS = 200; // 防御：异常的 c/r 不画巨块

interface KImage {
  url: string;
  c?: number;
  r?: number;
}
export interface Placement {
  id: number;
  x0: number;
  y0: number;
  maxRow: number;
  maxCol: number;
}

function parseKeys(s: string): Record<string, string> {
  const o: Record<string, string> = {};
  for (const kv of s.split(",")) {
    const i = kv.indexOf("=");
    if (i > 0) o[kv.slice(0, i)] = kv.slice(i + 1);
  }
  return o;
}

const num = (v: string | undefined): number | undefined => {
  if (v === undefined) return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
};

/** 把原始 RGB/RGBA 像素转成 PNG data URL（f=24/32；claude 用 f=100，这里只为协议完整）。 */
function rawToUrl(b64: string, fmt: number, w: number, h: number): string | null {
  try {
    const bin = atob(b64);
    const bpp = fmt === 24 ? 3 : 4;
    if (bin.length < w * h * bpp) return null;
    const cv = document.createElement("canvas");
    cv.width = w;
    cv.height = h;
    const ctx = cv.getContext("2d");
    if (!ctx) return null;
    const img = ctx.createImageData(w, h);
    for (let p = 0, q = 0; p < w * h; p++, q += bpp) {
      img.data[p * 4] = bin.charCodeAt(q);
      img.data[p * 4 + 1] = bin.charCodeAt(q + 1);
      img.data[p * 4 + 2] = bin.charCodeAt(q + 2);
      img.data[p * 4 + 3] = bpp === 4 ? bin.charCodeAt(q + 3) : 255;
    }
    ctx.putImageData(img, 0, 0);
    return cv.toDataURL("image/png");
  } catch {
    return null;
  }
}

/** 扫可视区里的占位格，按「图片 id + 左上角(视口内行列)」归成放置块。纯函数，便于用 headless 终端测。 */
export function scanPlacements(term: Pick<Terminal, "buffer" | "cols" | "rows">): Map<string, Placement> {
  const found = new Map<string, Placement>();
  const buf = term.buffer.active;
  const top = buf.viewportY;
  const cols = term.cols;
  const rows = term.rows;
  const cell = buf.getNullCell();
  for (let y = 0; y < rows; y++) {
    const line = buf.getLine(top + y);
    if (!line || !line.translateToString(true).includes("\u{10EEEE}")) continue;
    let prev: { id: number; row: number; col: number } | null = null;
    for (let x = 0; x < cols; x++) {
      if (!line.getCell(x, cell)) break;
      const chars = cell.getChars();
      if (chars.codePointAt(0) !== PLACEHOLDER) {
        prev = null;
        continue;
      }
      const id = cell.isFgRGB() || cell.isFgPalette() ? cell.getFgColor() : 0;
      const marks = Array.from(chars.slice(2)).map((c) => DIA_INDEX.get(c.codePointAt(0)!));
      const left: { id: number; row: number; col: number } | null = prev && prev.id === id ? prev : null;
      // 省略的变音符按 kitty 规则从左邻格继承：同行号，列号 +1
      const row: number = marks[0] ?? (left ? left.row : 0);
      const col: number = marks[1] ?? (left && left.row === row ? left.col + 1 : 0);
      prev = { id, row, col };
      const key = `${id}:${y - row}:${x - col}`;
      const p = found.get(key);
      if (p) {
        p.maxRow = Math.max(p.maxRow, row);
        p.maxCol = Math.max(p.maxCol, col);
      } else found.set(key, { id, x0: x - col, y0: y - row, maxRow: row, maxCol: col });
    }
  }
  return found;
}

/** 挂到已 open() 的终端上；返回的 IDisposable 负责卸载处理器和叠加层。 */
export function attachKittyImages(term: Terminal): IDisposable {
  const images = new Map<number, KImage>();
  const els = new Map<string, HTMLDivElement>();
  const screen = term.element?.querySelector<HTMLElement>(".xterm-screen") ?? null;
  const layer = document.createElement("div");
  layer.className = "term-kitty-layer";
  screen?.appendChild(layer);

  let pending: { keys: Record<string, string>; data: string } | null = null;
  let raf = 0;
  let seen = false; // 收到过图片后才开始逐帧扫描，没用到的终端零开销

  const store = (id: number, img: KImage) => {
    images.delete(id);
    images.set(id, img);
    while (images.size > MAX_IMAGES) images.delete(images.keys().next().value as number);
    seen = true;
    schedule();
  };

  const handle = (keys: Record<string, string>, payload: string) => {
    const a = keys.a || "t";
    const id = num(keys.i);
    if (a === "d") {
      const d = keys.d || "a";
      if (d === "a" || d === "A") images.clear();
      else if ((d === "i" || d === "I") && id) images.delete(id);
      schedule();
      return;
    }
    if (!id) return;
    if (a === "p") {
      // 只登记占位符模式(U=1)的放置尺寸
      const img = images.get(id);
      if (img && keys.U === "1") store(id, { ...img, c: num(keys.c) ?? img.c, r: num(keys.r) ?? img.r });
      return;
    }
    if (a !== "t" && a !== "T") return;
    if ((keys.t || "d") !== "d" || keys.o) return; // 只支持直传、不压缩
    const f = Number(keys.f || "32");
    let url: string | null = null;
    if (f === 100) url = "data:image/png;base64," + payload.replace(/\s+/g, "");
    else if (f === 24 || f === 32) {
      const w = num(keys.s);
      const h = num(keys.v);
      if (w && h && w * h <= 4096 * 4096) url = rawToUrl(payload, f, w, h);
    }
    if (!url) return;
    const prev = images.get(id);
    store(id, {
      url,
      c: keys.U === "1" ? num(keys.c) : prev?.c,
      r: keys.U === "1" ? num(keys.r) : prev?.r,
    });
  };

  const apc = term.parser.registerApcHandler({ final: "G" }, (data) => {
    try {
      const semi = data.indexOf(";");
      const keys = parseKeys(semi >= 0 ? data.slice(0, semi) : data);
      const payload = semi >= 0 ? data.slice(semi + 1) : "";
      // 分块传输：m=1 表示后面还有块；后续块只带 m(和 q)，参数以首块为准
      if (pending) {
        pending.data += payload;
        if (keys.m !== "1") {
          const p = pending;
          pending = null;
          handle(p.keys, p.data);
        } else if (pending.data.length > 16 * 1024 * 1024) pending = null;
        return true;
      }
      if (keys.m === "1") {
        pending = { keys, data: payload };
        return true;
      }
      handle(keys, payload);
    } catch {
      /* 坏序列直接吞掉，别让它变成屏幕上的乱码 */
    }
    return true;
  });

  const render = () => {
    raf = 0;
    if (!screen || !seen) return;
    const cw = screen.clientWidth / term.cols;
    const ch = screen.clientHeight / term.rows;
    const found = scanPlacements(term);
    const bg = term.options.theme?.background || "#1b1e24";
    for (const [key, p] of found) {
      const img = images.get(p.id);
      const c = Math.min(img?.c ?? p.maxCol + 1, MAX_CELLS);
      const r = Math.min(img?.r ?? p.maxRow + 1, MAX_CELLS);
      let el = els.get(key);
      if (!el) {
        el = document.createElement("div");
        el.className = "term-kitty-img";
        els.set(key, el);
        layer.appendChild(el);
      }
      el.style.cssText = `left:${p.x0 * cw}px;top:${p.y0 * ch}px;width:${c * cw}px;height:${r * ch}px;background:${bg}`;
      // 图不在(比如重启后回放的旧占位格)：只盖底色，免得露出一排方框字形
      const url = img?.url ?? "";
      if (el.dataset.url !== url) {
        el.dataset.url = url;
        el.replaceChildren();
        if (url) {
          const im = document.createElement("img");
          im.src = url;
          im.draggable = false;
          el.appendChild(im);
        }
      }
    }
    for (const [key, el] of els)
      if (!found.has(key)) {
        el.remove();
        els.delete(key);
      }
  };

  function schedule() {
    if (!raf) raf = requestAnimationFrame(render);
  }

  const subs = [term.onRender(schedule), term.onScroll(schedule), term.onResize(schedule)];

  return {
    dispose() {
      if (raf) cancelAnimationFrame(raf);
      apc.dispose();
      subs.forEach((s) => s.dispose());
      layer.remove();
      images.clear();
      els.clear();
    },
  };
}
