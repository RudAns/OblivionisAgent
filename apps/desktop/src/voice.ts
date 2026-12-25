/*
 * 会话语音热键：给某个会话绑一个全局热键，按住说话、松开自动发送（App 在后台也能用）。
 *
 * 不自己做语音识别——复用官方 claude CLI 自带的语音听写（/voice，tap 模式：按一下开始、再按一下停止并发送）：
 *   - 绑了热键的会话，终端启动时带 `--settings`（lib.rs voice_launch）打开 tap 听写，只作用于该进程；
 *   - 全局热键按下/松开 → 往该终端 PTY 写 claude 的 pushToTalk 键（默认空格）。
 * 录音由 claude 进程自己从麦克风采集、走订阅账号的 Anthropic 语音转写 → 合规，且与窗口是否激活无关。
 * 限制：claude 听写不支持中文（支持韩/日/英等 20 种），且只在输入框为空时空格才是「开始录音」。
 * 同一个空格键在不同画面下含义不同（开始 / 停止 / 打一个空格 / 确认框里的选择），所以不能盲发：
 * createVoiceController 先读终端画面(readPrompt)再决定发不发。
 */

import type { Terminal } from "@xterm/xterm";

export const VOICE_EVENT = "oblivionis-voice";
/** 终端 → App：这次语音实际进行到哪一步（据画面判断，不是据按键猜） */
export const VOICE_STATUS_EVENT = "oblivionis-voice-status";
export const VOICE_KEYS_STORE = "oblivionis-voice-hotkeys";
export const VOICE_LANG_STORE = "oblivionis-voice-lang";
export const VOICE_LANG_DEFAULT = "korean";

/** claude 听写支持的语言(官方文档列表)；值写进 claude 的 `language` 设置。 */
export const VOICE_LANGS: [string, string][] = [
  ["korean", "한국어 · 韩语"],
  ["japanese", "日本語 · 日语"],
  ["english", "English · 英语"],
  ["french", "Français · 法语"],
  ["german", "Deutsch · 德语"],
  ["spanish", "Español · 西班牙语"],
  ["russian", "Русский · 俄语"],
  ["italian", "Italiano · 意大利语"],
  ["portuguese", "Português · 葡萄牙语"],
  ["indonesian", "Bahasa Indonesia · 印尼语"],
  ["ukrainian", "Українська · 乌克兰语"],
  ["polish", "Polski · 波兰语"],
  ["czech", "Čeština · 捷克语"],
  ["dutch", "Nederlands · 荷兰语"],
  ["danish", "Dansk · 丹麦语"],
  ["swedish", "Svenska · 瑞典语"],
  ["norwegian", "Norsk · 挪威语"],
  ["greek", "Ελληνικά · 希腊语"],
  ["turkish", "Türkçe · 土耳其语"],
  ["hindi", "हिन्दी · 印地语"],
];

export interface VoiceEventDetail {
  nodeId: string;
  phase: "start" | "stop";
}

export function loadVoiceKeys(): Record<string, string> {
  try {
    const v = JSON.parse(localStorage.getItem(VOICE_KEYS_STORE) || "{}");
    if (v && typeof v === "object") {
      const out: Record<string, string> = {};
      for (const [k, s] of Object.entries(v)) if (typeof s === "string" && s) out[k] = s;
      return out;
    }
  } catch {
    /* ignore */
  }
  return {};
}

export function loadVoiceLang(): string {
  const v = localStorage.getItem(VOICE_LANG_STORE) || "";
  return VOICE_LANGS.some(([c]) => c === v) ? v : VOICE_LANG_DEFAULT;
}

const MOD_CODES = new Set([
  "ControlLeft",
  "ControlRight",
  "AltLeft",
  "AltRight",
  "ShiftLeft",
  "ShiftRight",
  "MetaLeft",
  "MetaRight",
  "OSLeft",
  "OSRight",
]);

/**
 * 把一次按键转成全局热键字符串（Tauri global-shortcut 格式，键名直接用 KeyboardEvent.code，
 * 如 "Ctrl+Alt+KeyK"、"F8"）。只按了修饰键 → null（继续等主键）。
 */
export function accelFromEvent(e: KeyboardEvent): string | null {
  if (MOD_CODES.has(e.code) || !e.code) return null;
  const mods: string[] = [];
  if (e.ctrlKey) mods.push("Ctrl");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey) mods.push("Shift");
  if (e.metaKey) mods.push("Super");
  return [...mods, e.code].join("+");
}

/** 不适合当全局热键的组合 → 返回原因；可用 → null。全局热键会把这个键从所有软件里"抢走"。 */
export function accelProblem(accel: string): string | null {
  const parts = accel.split("+");
  const key = parts[parts.length - 1] ?? "";
  const mods = new Set(parts.slice(0, -1));
  const fkey = /^F([1-9]|1[0-9]|2[0-4])$/.test(key) || key === "Pause" || key === "ScrollLock";
  if (!fkey && !mods.has("Ctrl") && !mods.has("Alt") && !mods.has("Super"))
    return "单独的字母/数字/符号键（或只加 Shift）会抢走全局打字，请加 Ctrl 或 Alt，或用 F1–F24";
  if (accel === "Alt+F4") return "Alt+F4 是关闭窗口";
  if ((mods.has("Ctrl") || mods.has("Shift")) && key === "Space" && mods.size === 1)
    return "Ctrl/Shift+空格 常被输入法用来切换中英文";
  if (mods.has("Super") && mods.size === 1) return "Win+单键 多被系统占用，请再加 Ctrl 或 Alt";
  return null;
}

/** 展示用："Ctrl+Alt+KeyK" → "Ctrl+Alt+K"，"Digit1" → "1"。 */
export function prettyAccel(accel: string): string {
  return accel
    .split("+")
    .map((p) => p.replace(/^Key([A-Z])$/, "$1").replace(/^Digit(\d)$/, "$1").replace(/^Numpad/, "Num"))
    .join("+");
}

export function emitVoice(detail: VoiceEventDetail) {
  window.dispatchEvent(new CustomEvent<VoiceEventDetail>(VOICE_EVENT, { detail }));
}

// ===== 读终端画面判断 claude 输入框状态 =====

export interface PromptView {
  /** none=没找到输入框(确认框/面板/正在启动)；empty=空(含灰色占位提示/识别中的临时文字)；text=有正式文字 */
  kind: "none" | "empty" | "text";
  text: string;
  /** 正在录音（输入框旁有 "● REC"） */
  rec: boolean;
  /** 输入框上下几行的文字(找报错用) */
  around: string;
}

const isRule = (s: string) => /^\s*─{20,}/.test(s);

/**
 * claude 输入框 = 上下两条 ─ 横线夹着、以 ❯ 或 > 开头的几行。实测(2.1.358)：正式文字用默认前景色，
 * 占位提示(Try "...")和听写中的临时文字是显式灰色 → 只数默认前景色的字。
 */
export function readPrompt(term: Pick<Terminal, "buffer" | "rows">): PromptView {
  const buf = term.buffer.active;
  const row = (y: number) => buf.getLine(buf.baseY + y)?.translateToString(true) ?? "";
  const none: PromptView = { kind: "none", text: "", rec: false, around: "" };
  let bottom = -1;
  for (let y = term.rows - 1; y >= Math.max(0, term.rows - 14); y--)
    if (isRule(row(y))) {
      bottom = y;
      break;
    }
  if (bottom < 0) return none;
  let top = -1;
  for (let y = bottom - 1; y >= 0; y--)
    if (isRule(row(y))) {
      top = y;
      break;
    }
  if (top < 0 || bottom - top < 2 || !/^\s*[❯>]/.test(row(top + 1))) return none;
  if (/^\s*[❯>]\s*\d+\.\s/.test(row(top + 1))) return none; // "❯ 1. Yes" = 确认框选项，不是输入框
  let text = "";
  const cell = buf.getNullCell();
  for (let y = top + 1; y < bottom; y++) {
    const line = buf.getLine(buf.baseY + y);
    if (!line) continue;
    const from = y === top + 1 ? row(y).search(/[❯>]/) + 1 : 0;
    for (let x = from; x < line.length; x++) {
      if (!line.getCell(x, cell) || cell.getWidth() === 0) continue;
      const ch = cell.getChars();
      if (/^[▁-█]$/.test(ch)) continue; // 录音时的音量光标
      text += ch && ch.trim() && cell.isFgDefault() ? ch : " ";
    }
  }
  text = text.replace(/\s+/g, " ").trim();
  let around = "";
  for (let y = Math.max(0, top - 3); y < term.rows; y++) if (y <= top || y >= bottom) around += row(y) + "\n";
  return { kind: text ? "text" : "empty", text, rec: /●\s*REC\b/.test(around), around };
}

export type VoiceStatus =
  | "listening" // 确认在录音了
  | "draft" // 输入框里有没发出去的文字，没录
  | "blocked" // 没有输入框(claude 在等确认/开着面板/还在启动)，没录
  | "norec" // 按了但没开始录音(多半没麦克风)
  | "processing" // 停止了，识别中
  | "nospeech" // 没识别到内容
  | "sent" // 已发送
  | "kept"; // 识别出来了但留在输入框没发(用户在打字等)

export interface VoiceController {
  start(): void;
  stop(): void;
  dispose(): void;
}

export function createVoiceController(o: {
  read: () => PromptView;
  /** 往 PTY 写 */
  send: (data: string) => void;
  /** 用户最近一次亲手输入的时刻(performance.now) */
  lastUserInput: () => number;
  onStatus: (s: VoiceStatus) => void;
}): VoiceController {
  let phase: "idle" | "starting" | "listening" | "processing" = "idle";
  let wantStop = false;
  let timer = 0;
  let t0 = 0;
  let last = "";
  let lastAt = 0;
  const now = () => performance.now();
  const end = (s?: VoiceStatus) => {
    phase = "idle";
    window.clearInterval(timer);
    timer = 0;
    if (s) o.onStatus(s);
  };
  const toProcessing = (tap: boolean) => {
    // 还在录才发"停止"；它已自己停了(60 秒没声音等)再发空格会变成重新开始录
    if (tap) o.send(" ");
    phase = "processing";
    t0 = lastAt = now();
    last = "";
    o.onStatus("processing");
  };
  const tick = () => {
    const p = o.read();
    if (phase === "starting") {
      if (p.rec) {
        phase = "listening";
        o.onStatus("listening");
        if (wantStop) toProcessing(true);
      } else if (now() - t0 > 3000) end("norec");
      return;
    }
    if (phase === "listening") {
      if (wantStop) toProcessing(p.rec);
      return;
    }
    if (phase !== "processing") return;
    if (p.kind === "none") return end("kept"); // 冒出确认框/面板：绝不补回车
    if (p.rec) {
      lastAt = now();
      return;
    }
    if (p.text !== last) {
      last = p.text;
      lastAt = now();
    }
    if (/No speech|No audio|connection failed/i.test(p.around)) return end("nospeech");
    if (/ranscribing/.test(p.around) && now() - t0 < 15000) return;
    if (now() - lastAt < 1200) return;
    if (p.kind === "empty") return end("sent"); // claude 自己发出去了(≥3 个词)
    // 不足 3 个词 claude 不自动发，文字会留在输入框 → 之后热键全失灵。替用户回车；用户在打字就不碰。
    const short = p.text.split(" ").length < 3;
    if (!short || o.lastUserInput() > t0) return end("kept");
    o.send("\r");
    end("sent");
  };
  return {
    start() {
      if (phase !== "idle") return;
      const p = o.read();
      if (!p.rec) {
        if (p.kind === "none") return o.onStatus("blocked");
        if (p.kind === "text") return o.onStatus("draft");
        o.send(" ");
      }
      wantStop = false;
      phase = "starting";
      t0 = now();
      timer = window.setInterval(tick, 100);
    },
    stop() {
      if (phase === "starting" || phase === "listening") wantStop = true;
    },
    dispose: () => end(),
  };
}
