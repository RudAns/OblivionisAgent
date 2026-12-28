import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { MdBody, applyStoredTheme, baseName, copyText } from "./DocViewer.js";
import { useT } from "../i18n/index.js";

export const DOC_RE = /\.(?:md|markdown|html?)$/i;
const HTML_RE = /\.html?$/i;

/** 用独立窗口打开一个 md/html(没有左侧列表)；同一文件已开着就聚焦。 */
export function openDocWindow(path: string, base: string): Promise<void> {
  return invoke("open_doc_window", { path, base, dark: document.documentElement.getAttribute("data-theme") !== "light" });
}

/** 文档里的链接：网页 → 浏览器；本地 md/html → 再开一个文档窗口；其它本地文件 → 默认程序(Rust 侧有白名单)。 */
function openLink(href: string, dir: string) {
  if (/^https?:/i.test(href)) return void invoke("open_path", { path: href, base: "" }).catch(() => {});
  let p = href.replace(/^file:\/\/\//i, "").replace(/[?#].*$/, "");
  try {
    p = decodeURIComponent(p);
  } catch {
    /* 不是合法的百分号编码：按原样 */
  }
  if (!p) return;
  void (DOC_RE.test(p) ? openDocWindow(p, dir) : invoke("open_path", { path: p, base: dir })).catch(() => {});
}

// 注入到 html 里的小垫片。iframe 是「能跑脚本、但没有同源身份」的沙箱，由此带来两处要补：
// ① localStorage 一碰就抛错，报告里常见的"记住主题"会让整段脚本挂掉 → 换成内存版；
// ② 页内锚点/链接会把 iframe 导航走 → 锚点就地滚动，其它链接交给外层打开。
const SHIM = `(()=>{for(const n of["localStorage","sessionStorage"]){try{window[n]}catch{const m=new Map();
Object.defineProperty(window,n,{configurable:true,value:{getItem:k=>m.get(""+k)??null,setItem:(k,v)=>void m.set(""+k,""+v),
removeItem:k=>void m.delete(""+k),clear:()=>m.clear(),key:i=>[...m.keys()][i]??null,get length(){return m.size}}})}}
addEventListener("click",e=>{if(e.defaultPrevented)return;const a=e.target.closest?.("a[href]");if(!a)return;
const h=a.getAttribute("href");if(/^(javascript|data|blob|mailto):/i.test(h))return;e.preventDefault();
if(h[0]!=="#")return parent.postMessage({oblLink:h},"*");let id=h.slice(1);try{id=decodeURIComponent(id)}catch{}
const t=id&&(document.getElementById(id)||document.getElementsByName(id)[0]);if(t)t.scrollIntoView();else if(!id||id==="top")scrollTo(0,0)})})()`;

/** 只认文档所在目录之下的相对路径：html 不该借我们的手去读别处的文件。 */
const isLocalRel = (s: string) => !!s && !/^(?:[a-z][a-z0-9+.-]*:|[\\/#])/i.test(s) && !s.includes("..");

/** srcdoc 里相对路径加载不到本地文件 → 把同目录下的图片/css/js 内联进去，再注入垫片。 */
async function prepareHtml(raw: string, dir: string): Promise<string> {
  const doc = new DOMParser().parseFromString(raw, "text/html");
  const rel = (el: Element, attr: string) => {
    const v = (el.getAttribute(attr) ?? "").replace(/[?#].*$/, "");
    try {
      const d = decodeURIComponent(v);
      return isLocalRel(v) && isLocalRel(d) ? d : "";
    } catch {
      return "";
    }
  };
  const jobs: Promise<void>[] = [];
  doc.querySelectorAll("img[src]").forEach((el) => {
    const p = rel(el, "src");
    if (p) jobs.push(invoke<string>("read_file_b64", { path: p, base: dir }).then((u) => el.setAttribute("src", u)));
  });
  doc.querySelectorAll('link[rel~="stylesheet"][href]').forEach((el) => {
    const p = rel(el, "href");
    if (!/\.css$/i.test(p)) return;
    jobs.push(
      invoke<string>("read_md", { path: `${dir}\\${p}` }).then((css) => {
        const st = doc.createElement("style");
        if (el.getAttribute("media")) st.media = el.getAttribute("media")!;
        st.textContent = css.replace(/<\/style/gi, "<\\/style");
        el.replaceWith(st);
      }),
    );
  });
  doc.querySelectorAll("script[src]").forEach((el) => {
    const p = rel(el, "src");
    if (!/\.m?js$/i.test(p)) return;
    jobs.push(
      invoke<string>("read_md", { path: `${dir}\\${p}` }).then((js) => {
        el.removeAttribute("src");
        el.textContent = js.replace(/<\/script/gi, "<\\/script");
      }),
    );
  });
  await Promise.allSettled(jobs);
  const s = doc.createElement("script");
  s.textContent = SHIM;
  doc.head.prepend(s);
  return (doc.compatMode === "CSS1Compat" ? "<!DOCTYPE html>" : "") + doc.documentElement.outerHTML;
}

/** 单文档窗口(label = doc-*，由 Rust open_doc_window 动态创建)：只有一条标题栏 + 正文。文件被改动时自动刷新。 */
export function DocWindow() {
  const t = useT();
  const path = (window as unknown as { __OBL_DOC__?: string }).__OBL_DOC__ ?? "";
  const dir = path.slice(0, Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/")));
  const isHtml = HTML_RE.test(path);
  const [body, setBody] = useState<string | null>(null);
  const [err, setErr] = useState("");
  const [copied, setCopied] = useState(false);
  const frameRef = useRef<HTMLIFrameElement>(null);

  useEffect(applyStoredTheme, []);

  const load = useCallback(async () => {
    try {
      const raw = await invoke<string>("read_md", { path });
      setBody(isHtml ? await prepareHtml(raw, dir) : raw);
      setErr("");
    } catch (e) {
      setErr(String(e));
    }
  }, [path, dir, isHtml]);

  // claude 边改边看：盯修改时间，变了才重读(MD 保持滚动位置)
  useEffect(() => {
    let last = -1;
    let busy = false;
    const tick = async () => {
      if (busy || document.hidden) return;
      busy = true;
      const m = await invoke<number>("doc_mtime", { path }).catch(() => 0);
      if (m !== last) {
        last = m;
        await load();
      }
      busy = false;
    };
    void tick();
    const id = window.setInterval(() => void tick(), 1500);
    return () => window.clearInterval(id);
  }, [path, load]);

  useEffect(() => {
    let last = 0;
    const onMsg = (e: MessageEvent) => {
      const href = (e.data as { oblLink?: unknown } | null)?.oblLink;
      // 必须真有人点过(激活会传到父页面)：不让文档里的脚本自己弹窗口/开网页
      if (e.source !== frameRef.current?.contentWindow || typeof href !== "string" || !navigator.userActivation.isActive) return;
      if (e.timeStamp - last < 800) return; // 激活状态会持续几秒，限流防连开
      last = e.timeStamp;
      openLink(href, dir);
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, [dir]);

  const copy = () =>
    void copyText(path).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    });

  return (
    <div className="docwin">
      <div className="md-main-h">
        <span className="md-main-name" title={path}>
          {isHtml ? "🌐 " : "📄 "}
          {baseName(path)}
        </span>
        <span className="md-main-meta doc-dir" title={dir}>
          {dir}
        </span>
        <span className="md-actions">
          <button className="md-open" onClick={copy} title={path}>
            {copied ? t("已复制 ✓") : t("复制路径")}
          </button>
          <button className="md-open" onClick={() => void invoke("reveal_path", { path, base: "" }).catch((e) => setErr(String(e)))}>
            {t("在文件夹中显示")}
          </button>
          <button className="md-open" onClick={() => void invoke("open_path", { path, base: "" }).catch((e) => setErr(String(e)))}>
            {t("用默认程序打开")}
          </button>
        </span>
      </div>
      <div className="md-render-wrap">
        {err && (
          <div className="md-hint">
            {t("读取失败：")}
            {err}
          </div>
        )}
        {body === null && !err && <div className="md-hint">{t("加载中…")}</div>}
        {body !== null && isHtml && (
          // 只给 allow-scripts、绝不能再加 allow-same-origin：两个一起给 = 文档脚本能摸到外层页面、调用本机命令
          <iframe ref={frameRef} className="md-html" sandbox="allow-scripts" srcDoc={body} title={baseName(path)} />
        )}
        {body !== null && !isHtml && <MdBody content={body} dir={dir} onLink={(h) => openLink(h, dir)} />}
      </div>
    </div>
  );
}
