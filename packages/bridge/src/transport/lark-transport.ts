import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { FeishuStatus } from "@oblivionis/shared";
import type { FeishuTransport, InboundFile, InboundMessage, ReplyOpts, ReplyStreamHandle } from "./transport.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** 判断飞书错误是否是限频/429（各种可能的表征都兜一下，用于自适应退避） */
function isFeishuRateLimit(e: unknown): boolean {
  const err = e as { message?: string; code?: number | string; response?: { status?: number; data?: { code?: number } } };
  const s = `${err?.message ?? ""} ${err?.code ?? ""} ${err?.response?.status ?? ""} ${err?.response?.data?.code ?? ""}`;
  return /429|frequen|too\s*many|rate.?limit|限频|频率|230020|11232/i.test(s);
}

/** 带指数退避的重试：最多 attempts 次。成功 true，全失败记日志并 false（投递尽力而为，不抛、不拖垮主链路） */
async function retry(fn: () => Promise<unknown>, attempts: number, log: (m: string) => void, what: string): Promise<boolean> {
  let delay = 500;
  for (let i = 0; i < attempts; i++) {
    try {
      await fn();
      return true;
    } catch (e) {
      if (i === attempts - 1) {
        log(`${what} 重试 ${attempts} 次仍失败: ${(e as Error).message}`);
        return false;
      }
      await sleep(isFeishuRateLimit(e) ? delay * 2 : delay); // 限频退更久
      delay *= 2;
    }
  }
  return false;
}

/** 按图片二进制头嗅探真实格式，给 claude 正确后缀(它按扩展名识别图片) */
function sniffImageExt(b: Buffer): string {
  if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "gif";
  if (b.length >= 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") return "webp";
  return "png";
}

/** 入站文件内联正文的体积上限（超过只截断内联前半段，原文件仍落地供 claude 用 Read 打开） */
const MAX_INLINE_FILE_BYTES = 512 * 1024;

/** 文本类附件白名单（按扩展名）：这些读出正文内联进 prompt，其余只给本地路径让 claude 自行 Read */
const TEXT_FILE_EXTS = new Set([
  "md", "markdown", "txt", "text", "log", "csv", "tsv", "json", "json5", "jsonc",
  "yml", "yaml", "toml", "ini", "conf", "cfg", "env", "xml", "html", "htm", "css", "scss", "less",
  "js", "mjs", "cjs", "ts", "tsx", "jsx", "vue", "svelte", "py", "rb", "php", "go", "rs", "java",
  "kt", "kts", "c", "h", "cpp", "hpp", "cc", "cs", "swift", "m", "sh", "bash", "zsh", "ps1", "bat",
  "sql", "graphql", "proto", "diff", "patch", "gradle", "properties", "dockerfile", "makefile",
]);

/** 文件名净化：去掉路径分隔符 / 父目录 / 控制字符，防穿越；保留扩展名，限长 */
function sanitizeFileName(name: string): string {
  const base = String(name || "file")
    .replace(/[/\\]/g, "_")
    .replace(/\.\.+/g, "_")
    .replace(/[<>:"|?*]/g, "_")
    .trim();
  const cleaned = base.replace(/^_+/, "") || "file";
  return cleaned.length > 80 ? cleaned.slice(-80) : cleaned;
}

/** 按扩展名判断是否文本类附件 */
function isTextFile(name: string): boolean {
  const m = /\.([a-z0-9]+)$/i.exec(name);
  const ext = m?.[1]?.toLowerCase();
  if (ext && TEXT_FILE_EXTS.has(ext)) return true;
  // 无扩展名的常见纯文本配置文件
  return /^(dockerfile|makefile|readme|license|changelog)$/i.test(name.trim());
}

export interface BotInfo {
  openId?: string;
  name?: string;
  appId?: string;
}

/** 判断一个 mention 是否是 @所有人 */
function isAtAllMention(m: any): boolean {
  const id = m?.id?.open_id ?? m?.id?.user_id ?? "";
  const name = String(m?.name ?? "");
  const key = String(m?.key ?? "");
  return id === "all" || name === "所有人" || name.toLowerCase() === "all" || /_?all\b/i.test(key);
}

/**
 * A1 富卡：把含 Markdown 表格的文本拆成 飞书卡 2.0 元素列表（markdown 段落 + 原生 table 组件）。
 * 没有表格 → 返回 null（调用方回退普通 markdown 卡）。解析尽力而为，异常上抛由调用方兜底。
 */
function mdToRichElements(text: string): unknown[] | null {
  const lines = text.split("\n");
  const isRow = (l: string) => /^\s*\|.*\|\s*$/.test(l);
  const isSep = (l: string) => /\|/.test(l) && /^[\s|:-]+$/.test(l) && /-{2,}|--/.test(l.replace(/[^|:-]/g, "-"));
  const cells = (l: string) =>
    l
      .trim()
      .replace(/^\||\|$/g, "")
      .split("|")
      .map((c) => c.trim());
  const els: unknown[] = [];
  let buf: string[] = [];
  let hasTable = false;
  const flush = () => {
    const t = buf.join("\n").trim();
    if (t) els.push({ tag: "markdown", content: t });
    buf = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const cur = lines[i]!;
    const nxt = lines[i + 1];
    if (isRow(cur) && nxt !== undefined && isSep(nxt)) {
      flush();
      const header = cells(cur);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && isRow(lines[i]!)) rows.push(cells(lines[i++]!));
      i--;
      const columns = header.map((h, ci) => ({
        name: `c${ci}`,
        display_name: h || " ",
        data_type: "text",
        width: "auto",
      }));
      const tableRows = rows.map((r) => {
        const o: Record<string, string> = {};
        header.forEach((_, ci) => (o[`c${ci}`] = r[ci] ?? ""));
        return o;
      });
      els.push({
        tag: "table",
        page_size: Math.min(Math.max(rows.length, 1), 10),
        row_height: "low",
        header_style: { background_style: "grey", bold: true },
        columns,
        rows: tableRows,
      });
      hasTable = true;
    } else {
      buf.push(cur);
    }
  }
  flush();
  return hasTable ? els : null;
}

export interface LarkOptions {
  appId: string;
  appSecret: string;
  domain: "feishu" | "lark";
  log: (level: "info" | "warn" | "error", msg: string) => void;
  onStatus: (status: FeishuStatus, detail?: string, bot?: BotInfo) => void;
}

/**
 * 飞书/Lark 真实传输层：基于 @larksuiteoapi/node-sdk 的 WebSocket 长连接。
 * 无需公网回调地址（开发者后台「事件订阅」选「长连接」）。
 *
 * 所需权限(scope)：im:message、im:message:send_as_bot、im:chat、im:resource。
 * 入站事件：im.message.receive_v1；出站：im.message.create。
 *
 * 注意：SDK 类型较复杂，这里用 any 包裹以保持脚手架可编译；
 * 接真实凭据联调时再按需收紧类型。
 */
export class LarkTransport implements FeishuTransport {
  readonly name = "lark";
  private cb: ((m: InboundMessage) => void) | null = null;
  private client: any = null;
  private wsClient: any = null;
  /** 机器人自身的 open_id，用于在群里判断是否被 @（启动后异步获取） */
  private botOpenId: string | null = null;
  /** openId -> 真实姓名缓存（通讯录接口结果；失败缓存 null 避免每条消息都打 API） */
  private nameCache = new Map<string, string | null>();
  /** 审批卡片按钮回调（PermissionBroker 注入） */
  private cardActionCb: ((requestId: string, decision: "allow" | "deny", operatorOpenId: string) => string) | null =
    null;
  /** 知识收件箱裁决卡片按钮回调（index 注入） */
  private knowledgeActionCb: ((id: string, action: "accept" | "dismiss", operatorOpenId: string) => string) | null =
    null;
  /** 已发出的审批卡：requestId -> {消息id, 标题, 详情}，裁决/超时后据此把卡更新成已决状态 */
  private permCards = new Map<string, { messageId: string; title: string; detail: string }>();

  constructor(private opts: LarkOptions) {}

  async start(): Promise<void> {
    if (!this.opts.appId || !this.opts.appSecret) {
      this.opts.onStatus("error", "缺少 App ID / App Secret");
      throw new Error("缺少飞书凭据");
    }
    this.opts.onStatus("connecting");

    const lark: any = await import("@larksuiteoapi/node-sdk");
    const domain = this.opts.domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu;
    const baseConfig = {
      appId: this.opts.appId,
      appSecret: this.opts.appSecret,
      domain,
    };

    this.client = new lark.Client(baseConfig);
    this.wsClient = new lark.WSClient(baseConfig);

    // 用一次真实 API 调用验证凭据 + 拿到机器人身份（open_id 用于群内 @ 判断）
    let bot: BotInfo = { appId: this.opts.appId };
    try {
      const resp: any = await this.client.request({ method: "GET", url: "/open-apis/bot/v3/info" });
      const b = resp?.bot ?? resp?.data?.bot ?? {};
      this.botOpenId = b.open_id ?? null;
      bot = { openId: b.open_id, name: b.app_name, appId: this.opts.appId };
      this.opts.log("info", `飞书凭据校验通过：机器人「${b.app_name ?? "?"}」 open_id=${b.open_id ?? "?"}`);
    } catch (e) {
      const msg = (e as Error).message || String(e);
      this.opts.onStatus("error", `凭据校验失败：${msg}`);
      throw new Error(`飞书凭据校验失败：${msg}`);
    }

    const eventDispatcher = new lark.EventDispatcher({}).register({
      "im.message.receive_v1": async (data: any) => {
        // 飞书长连接要求尽快 ack，超时(~3s)会重投同一条消息。以前 await 完整处理(拉引用/下图片/查名字)
        // 才返回，又没去重 → 一次重投 = 多跑一整轮 claude。现在：按 message_id 去重 + 立即 ack、后台处理。
        const mid = String(data?.message?.message_id ?? "");
        if (mid && this.seenMessage(mid)) {
          this.opts.log("info", `飞书重投的消息已忽略 message_id=${mid}`);
          return;
        }
        void this.handleInbound(data).catch((e) => {
          this.opts.log("error", `解析入站消息失败: ${(e as Error).message}`);
        });
      },
      // 卡片按钮回调：工具权限审批(requestId+decision) / 知识收件箱裁决(kind=knowledge)。校验都在回调内做(仅主人有效)
      "card.action.trigger": async (data: any) => {
        try {
          const value = data?.action?.value ?? {};
          const operator = String(data?.operator?.open_id ?? "");
          // 知识收件箱裁决卡
          if (value.kind === "knowledge" && this.knowledgeActionCb) {
            const action = value.action === "accept" ? "accept" : "dismiss";
            const toast = this.knowledgeActionCb(String(value.id ?? ""), action, operator);
            return { toast: { type: "info", content: toast } };
          }
          // 技能「操作按钮」：点了把 send 当作该会话的新一条消息回灌，走正常入站流程(路由/技能/脱敏都复用)
          if (value.kind === "session-input" && this.cb) {
            const send = String(value.send ?? "");
            const cid = String(value.chatId ?? "");
            if (send && cid) {
              const senderName = (await this.getUserName(operator, cid)) ?? operator ?? "unknown";
              this.cb({ chatId: cid, senderId: operator || "unknown", senderName, text: send, isMention: true, raw: data });
              return { toast: { type: "info", content: "已发送 ✓" } };
            }
          }
          const requestId = String(value.requestId ?? "");
          const decision = value.decision === "allow" ? "allow" : "deny";
          if (requestId && this.cardActionCb) {
            const toast = this.cardActionCb(requestId, decision, operator);
            return { toast: { type: "info", content: toast } };
          }
        } catch (e) {
          this.opts.log("warn", `卡片回调处理失败: ${(e as Error).message}`);
        }
        return { toast: { type: "info", content: "已收到" } };
      },
    });

    this.wsClient.start({ eventDispatcher });
    this.opts.onStatus("connected", `domain=${this.opts.domain}`, bot);
    this.opts.log("info", `LarkTransport 长连接已启动（domain=${this.opts.domain}）`);
  }

  async stop(): Promise<void> {
    try {
      // SDK(1.66) 的 WSClient 只有 close()，没有 stop()——以前这里是空操作：旧长连接+心跳一直活着，
      // 每次重连/改凭据就多挂一条，飞书事件被分到多条连接上。
      this.wsClient?.close?.({ force: true });
      this.wsClient = null;
    } catch {
      /* ignore */
    }
    this.opts.onStatus("disconnected");
  }

  /** 近 10 分钟见过的 message_id(到期清理，防无限增长)。见过返回 true，没见过则记下并返回 false。 */
  private seenIds = new Map<string, number>();
  private seenMessage(id: string): boolean {
    const now = Date.now();
    if (this.seenIds.size > 500) {
      for (const [k, t] of this.seenIds) if (now - t > 10 * 60_000) this.seenIds.delete(k);
    }
    const t = this.seenIds.get(id);
    if (t !== undefined && now - t <= 10 * 60_000) return true;
    this.seenIds.set(id, now);
    return false;
  }

  private async handleInbound(data: any): Promise<void> {
    const message = data?.message ?? {};
    const sender = data?.sender ?? {};
    const chatId: string = message.chat_id;
    if (!chatId) return;

    // 解析本条消息：文本(text)/图片(image)/文件(file)/富文本(post)。其它类型(音频/贴纸…)且无文本无图无文件 → 跳过。
    const { text, imageKeys, fileKeys } = this.extractContent(message.message_type, message.content);
    if (!text && imageKeys.length === 0 && fileKeys.length === 0) return;

    const chatType: string = message.chat_type ?? "p2p"; // p2p | group
    const mentions: any[] = Array.isArray(message.mentions) ? message.mentions : [];

    // @所有人 一律过滤：机器人不回（即便同时@了机器人）
    if (mentions.some(isAtAllMention)) {
      this.opts.log("info", "忽略 @所有人 消息");
      return;
    }

    const isMention =
      chatType !== "group" ||
      (this.botOpenId
        ? mentions.some((m) => m?.id?.open_id === this.botOpenId)
        : mentions.length > 0);

    // 仅在机器人被 @（或单聊）时才拉取引用消息 + 下载图片（与原 quoted 逻辑一致，省无谓下载）。
    // text 始终透传（triggerMode=all 的群靠 router 决定触发，不在这里早退）。
    let quoted: string | undefined;
    const images: string[] = [];
    const files: InboundFile[] = [];
    if (isMention) {
      let parentImageKeys: string[] = [];
      let parentFileKeys: Array<{ key: string; name: string }> = [];
      let parentMsgId: string | undefined;
      if (message.parent_id) {
        const parent = await this.fetchMessage(message.parent_id);
        if (parent) {
          quoted =
            parent.text ||
            (parent.imageKeys.length
              ? "[图片]"
              : parent.fileKeys.length
                ? `[文件] ${parent.fileKeys.map((f) => f.name).join("、")}`
                : undefined);
          parentImageKeys = parent.imageKeys;
          parentFileKeys = parent.fileKeys;
          parentMsgId = message.parent_id;
        }
      }
      let idx = 0;
      for (const k of imageKeys) {
        const p = await this.downloadImage(message.message_id, k, idx++);
        if (p) images.push(p);
      }
      if (parentMsgId && parentImageKeys.length) {
        for (const k of parentImageKeys) {
          const p = await this.downloadImage(parentMsgId, k, idx++);
          if (p) images.push(p);
        }
      }
      // 文件附件：本条消息 + 被引用消息（截图里那种「回复某文件并 @机器人」就是落在父消息）。
      let fidx = 0;
      for (const f of fileKeys) {
        const got = await this.downloadFile(message.message_id, f.key, f.name, fidx++);
        if (got) files.push(got);
      }
      if (parentMsgId && parentFileKeys.length) {
        for (const f of parentFileKeys) {
          const got = await this.downloadFile(parentMsgId, f.key, f.name, fidx++);
          if (got) files.push(got);
        }
      }
    }

    const senderId: string = sender?.sender_id?.open_id ?? sender?.sender_id?.union_id ?? "unknown";
    // 真实姓名：通讯录接口按 open_id 查（带缓存）；拿不到再退回 user_id
    const senderName =
      (await this.getUserName(senderId, chatId)) ?? sender?.sender_id?.user_id ?? "unknown";

    this.cb?.({
      chatId,
      messageId: message.message_id,
      senderId,
      senderName,
      text,
      isMention,
      quoted,
      images: images.length ? images : undefined,
      files: files.length ? files : undefined,
      raw: data,
    });
  }

  /** 解析消息内容：返回纯文本 + 图片 key + 文件 key。支持 text / image / file / post(富文本)。 */
  private extractContent(
    type: string,
    contentStr: string,
  ): { text: string; imageKeys: string[]; fileKeys: Array<{ key: string; name: string }> } {
    const imageKeys: string[] = [];
    const fileKeys: Array<{ key: string; name: string }> = [];
    let text = "";
    try {
      if (!contentStr) return { text, imageKeys, fileKeys };
      const c = JSON.parse(contentStr);
      if (type === "text") {
        text = c?.text ?? "";
      } else if (type === "image") {
        if (c?.image_key) imageKeys.push(c.image_key);
      } else if (type === "file") {
        // 文件附件消息：content = {file_key, file_name}
        if (c?.file_key) fileKeys.push({ key: c.file_key, name: typeof c?.file_name === "string" ? c.file_name : "file" });
      } else if (type === "post") {
        // post 可能按 locale 包一层(zh_cn/en_us…)；content 是「段落数组」，每段是「元素数组」
        const body = c?.zh_cn || c?.en_us || c?.ja_jp || c;
        if (body?.title) text += body.title + "\n";
        const paras: any[] = Array.isArray(body?.content) ? body.content : [];
        for (const para of paras) {
          if (!Array.isArray(para)) continue;
          for (const el of para) {
            if (el?.tag === "text") text += el.text ?? "";
            else if (el?.tag === "a") text += el.text ?? el.href ?? "";
            else if (el?.tag === "at") text += `@${el.user_name ?? ""}`;
            else if (el?.tag === "img" && el.image_key) imageKeys.push(el.image_key);
          }
          text += "\n";
        }
        text = text.trim();
      }
    } catch {
      /* 解析失败 → 空 */
    }
    return { text, imageKeys, fileKeys };
  }

  /** 下载飞书消息里的图片资源(需 im:resource 权限)，按真实格式存到 ~/.oblivionis/inbound-images，返回本地绝对路径 */
  private async downloadImage(messageId: string, fileKey: string, idx: number): Promise<string | undefined> {
    if (!this.client || !messageId || !fileKey) return undefined;
    try {
      const res: any = await this.client.im.messageResource.get({
        path: { message_id: messageId, file_key: fileKey },
        params: { type: "image" },
      });
      // 收成 buffer 以嗅探真实格式（claude 按扩展名识别图片）
      let buf: Buffer | undefined;
      if (typeof res?.getReadableStream === "function") {
        const chunks: Buffer[] = [];
        for await (const ch of res.getReadableStream()) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
        buf = Buffer.concat(chunks);
      }
      const dir = join(homedir(), ".oblivionis", "inbound-images");
      mkdirSync(dir, { recursive: true });
      const safeMsg = String(messageId).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40);
      if (buf && buf.length) {
        const path = join(dir, `${safeMsg}_${idx}.${sniffImageExt(buf)}`);
        writeFileSync(path, buf);
        return path;
      }
      // 退路：SDK 仅暴露 writeFile（拿不到 buffer 嗅探，默认 png）
      if (typeof res?.writeFile === "function") {
        const path = join(dir, `${safeMsg}_${idx}.png`);
        await res.writeFile(path);
        return path;
      }
    } catch (e) {
      this.opts.log("warn", `下载飞书图片失败(${String(fileKey).slice(0, 10)}…): ${(e as Error).message}`);
    }
    return undefined;
  }

  /**
   * 下载飞书消息里的文件附件(需 im:resource 权限)，存到 ~/.oblivionis/inbound-files，返回本地路径。
   * 文本类附件顺手读出正文(截断到上限)内联；二进制只留路径供 claude 用 Read 打开。
   */
  private async downloadFile(messageId: string, fileKey: string, fileName: string, idx: number): Promise<InboundFile | undefined> {
    if (!this.client || !messageId || !fileKey) return undefined;
    try {
      const res: any = await this.client.im.messageResource.get({
        path: { message_id: messageId, file_key: fileKey },
        params: { type: "file" },
      });
      let buf: Buffer | undefined;
      if (typeof res?.getReadableStream === "function") {
        const chunks: Buffer[] = [];
        for await (const ch of res.getReadableStream()) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
        buf = Buffer.concat(chunks);
      }
      const dir = join(homedir(), ".oblivionis", "inbound-files");
      mkdirSync(dir, { recursive: true });
      const safeMsg = String(messageId).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24);
      const safeName = sanitizeFileName(fileName);
      const path = join(dir, `${safeMsg}_${idx}_${safeName}`);
      if (buf && buf.length) {
        writeFileSync(path, buf);
      } else if (typeof res?.writeFile === "function") {
        await res.writeFile(path);
      } else {
        return undefined;
      }
      // 文本类附件：读出正文内联（截断到上限）。源用已收到的 buffer，没有再回读磁盘。
      let inlineText: string | undefined;
      if (isTextFile(safeName)) {
        const source = buf ?? (existsSync(path) ? readFileSync(path) : undefined);
        if (source && source.length) {
          const slice = source.subarray(0, MAX_INLINE_FILE_BYTES).toString("utf8");
          inlineText = source.length > MAX_INLINE_FILE_BYTES ? `${slice}\n…（文件超过 ${Math.round(MAX_INLINE_FILE_BYTES / 1024)}KB，已截断）` : slice;
        }
      }
      return { name: fileName, path, text: inlineText };
    } catch (e) {
      this.opts.log("warn", `下载飞书文件失败(${fileName}): ${(e as Error).message}`);
    }
    return undefined;
  }

  /**
   * open_id -> 真实姓名（带缓存，含失败也缓存避免每条都打 API）。
   * 1) 通讯录接口 contact/v3/users/:id —— 需通讯录读权限 + 数据范围含该用户；
   * 2) 拿不到就退回「群成员列表」im/v1/chats/:id/members —— 机器人在群里就能读，不依赖通讯录权限，
   *    群里常见的访客/外部成员用这条兜底，并顺手把整群成员名字缓存起来。
   */
  private async getUserName(openId: string, chatId?: string): Promise<string | undefined> {
    if (!openId || openId === "unknown" || !this.client) return undefined;
    if (this.nameCache.has(openId)) return this.nameCache.get(openId) ?? undefined;
    let name = await this.contactName(openId);
    if (!name && chatId) name = await this.chatMemberName(chatId, openId);
    this.nameCache.set(openId, name ?? null);
    return name;
  }

  /** 通讯录接口查名（失败把飞书真实 code/msg 带出来便于判断缺权限还是参数问题） */
  private async contactName(openId: string): Promise<string | undefined> {
    try {
      const resp: any = await this.client.contact.user.get({
        path: { user_id: openId },
        params: { user_id_type: "open_id" },
      });
      const u = resp?.data?.user ?? resp?.user ?? {};
      return u.name || u.nickname || undefined;
    } catch (e) {
      const err = e as { response?: { data?: { code?: number; msg?: string } }; message?: string };
      const fb = err.response?.data;
      const detail = fb?.code != null ? `code=${fb.code} msg=${fb.msg}` : err.message;
      this.opts.log(
        "warn",
        `通讯录查名失败(${openId.slice(0, 12)}…): ${detail}` +
          (fb?.code === 99991672 || fb?.code === 99991661
            ? "（缺 contact:user.base:readonly 或数据范围没含该用户，转用群成员兜底）"
            : ""),
      );
      return undefined;
    }
  }

  /** 从群成员列表里找该 open_id 的名字（顺手缓存全群成员名，少打 API） */
  private async chatMemberName(chatId: string, openId: string): Promise<string | undefined> {
    try {
      let found: string | undefined;
      let pageToken: string | undefined;
      do {
        const resp: any = await this.client.im.chatMembers.get({
          path: { chat_id: chatId },
          params: { member_id_type: "open_id", page_size: 100, ...(pageToken ? { page_token: pageToken } : {}) },
        });
        const data = resp?.data ?? resp ?? {};
        const items: any[] = data?.items ?? [];
        for (const it of items) {
          const id: string | undefined = it?.member_id;
          const nm: string | undefined = it?.name;
          if (id && nm && !this.nameCache.has(id)) this.nameCache.set(id, nm);
          if (id === openId && nm) found = nm;
        }
        pageToken = data?.has_more ? data?.page_token : undefined;
      } while (pageToken && !found);
      return found;
    } catch (e) {
      const err = e as { response?: { data?: { code?: number; msg?: string } }; message?: string };
      const fb = err.response?.data;
      this.opts.log(
        "warn",
        `群成员查名失败(${chatId.slice(0, 12)}…): ${fb?.code != null ? `code=${fb.code} msg=${fb.msg}` : err.message}`,
      );
      return undefined;
    }
  }

  /** 通过消息 id 读取被引用消息：返回文本 + 图片 key + 文件 key（图片/文件/post 都能读） */
  private async fetchMessage(
    messageId: string,
  ): Promise<{ text: string; imageKeys: string[]; fileKeys: Array<{ key: string; name: string }> } | undefined> {
    try {
      const resp: any = await this.client.im.message.get({ path: { message_id: messageId } });
      const items = resp?.data?.items ?? resp?.items ?? [];
      const item = items[0];
      if (!item) return undefined;
      const type: string = item?.msg_type ?? item?.body?.msg_type ?? "text";
      const content: string = item?.body?.content ?? "";
      return this.extractContent(type, content);
    } catch (e) {
      this.opts.log("warn", `读取被引用消息失败: ${(e as Error).message}`);
    }
    return undefined;
  }

  async reply(chatId: string, text: string, opts?: ReplyOpts): Promise<void> {
    if (!this.client) throw new Error("LarkTransport 未启动");
    const log = (m: string) => this.opts.log("warn", m);

    // 优先发交互卡片(markdown)，带退避重试投递；都失败再回退纯文本(也重试)
    const cardOk = await retry(
      () =>
        this.sendContent(
          chatId,
          opts?.replyToMessageId,
          "interactive",
          this.richCard(text, opts?.atUserId, opts?.fromLabel),
          opts?.inThread,
        ),
      2,
      log,
      "回复卡片",
    );
    if (cardOk) return;
    // 回退纯文本：不带 thread(threading 出错时也能发出去)
    const body = opts?.atUserId ? `<at user_id="${opts.atUserId}"></at> ${text}` : text;
    await retry(
      () => this.sendContent(chatId, opts?.replyToMessageId, "text", JSON.stringify({ text: body })),
      2,
      log,
      "回复纯文本",
    );
  }

  /** 把一段文本作为飞书文件发出(长报告/补丁/CSV 用，避免塞进巨大气泡)。失败返回 false。 */
  async sendTextFile(
    chatId: string,
    fileName: string,
    content: string,
    replyToMessageId?: string,
  ): Promise<boolean> {
    if (!this.client) return false;
    try {
      const { Readable } = await import("node:stream");
      const buf = Buffer.from(content, "utf8");
      // im.file.create(file_type=stream) → file_key → 发 file 消息(链路已验证)
      const up: any = await this.client.im.file.create({
        data: { file_type: "stream", file_name: fileName, file: Readable.from(buf) as any },
      });
      const fileKey = up?.file_key ?? up?.data?.file_key;
      if (!fileKey) return false;
      await this.sendContent(chatId, replyToMessageId, "file", JSON.stringify({ file_key: fileKey }));
      return true;
    } catch (e) {
      this.opts.log("warn", `发送文件失败: ${(e as Error).message}`);
      return false;
    }
  }

  /** 发送一张交互卡片(通用，供 /status 等富卡复用)；可选引用回复。失败返回 false。 */
  async sendCard(chatId: string, card: unknown, replyToMessageId?: string): Promise<boolean> {
    if (!this.client) return false;
    try {
      await this.sendContent(chatId, replyToMessageId, "interactive", JSON.stringify(card));
      return true;
    } catch (e) {
      this.opts.log("warn", `发送卡片失败: ${(e as Error).message}`);
      return false;
    }
  }

  /** 引用回复或直接发送（msgType: text | interactive | post …）；返回新消息的 message_id（流式卡用它来 patch） */
  private async sendContent(
    chatId: string,
    replyToMessageId: string | undefined,
    msgType: string,
    content: string,
    inThread?: boolean,
  ): Promise<string | undefined> {
    let res: { data?: { message_id?: string } };
    if (replyToMessageId) {
      res = await this.client.im.message.reply({
        path: { message_id: replyToMessageId },
        data: { msg_type: msgType, content, ...(inThread ? { reply_in_thread: true } : {}) },
      });
    } else {
      res = await this.client.im.message.create({
        params: { receive_id_type: "chat_id" },
        data: { receive_id: chatId, msg_type: msgType, content },
      });
    }
    return res?.data?.message_id;
  }

  /** 回复卡 JSON：update_multi=true 才允许之后 patch；running 时尾部缀输入指示；fromLabel 标注作答会话 */
  private answerCard(text: string, atUserId?: string, running?: boolean, fromLabel?: string): string {
    const at = atUserId ? `<at id=${atUserId}></at> ` : "";
    const body = (text || "…") + (running ? " ▍" : "");
    const notes: string[] = [];
    if (running) notes.push("正在输入…");
    if (fromLabel) notes.push(`🔹 由「${fromLabel}」作答`);
    return JSON.stringify({
      config: { wide_screen_mode: true, update_multi: true },
      elements: [
        { tag: "markdown", content: at + body },
        ...(notes.length ? [{ tag: "note", elements: [{ tag: "plain_text", content: notes.join("  ·  ") }] }] : []),
      ],
    });
  }

  /** A1 富卡：回复含 Markdown 表格时渲染成 飞书原生表格(卡 2.0)；无表格/异常都回退普通 markdown 卡。
   *  只在"定稿"时用(流式中途仍用普通卡)，避免半截表格。 */
  private richCard(text: string, atUserId?: string, fromLabel?: string): string {
    try {
      const els = mdToRichElements(text);
      if (els && els.length) {
        const at = atUserId ? `<at id=${atUserId}></at> ` : "";
        const first = els[0] as { tag?: string; content?: string };
        if (first?.tag === "markdown") first.content = at + (first.content ?? "");
        else if (at.trim()) els.unshift({ tag: "markdown", content: at.trim() });
        if (fromLabel) els.push({ tag: "note", elements: [{ tag: "plain_text", content: `🔹 由「${fromLabel}」作答` }] });
        return JSON.stringify({ schema: "2.0", config: { update_multi: true }, body: { elements: els } });
      }
    } catch (e) {
      this.opts.log("warn", `富卡渲染失败，回退普通卡: ${(e as Error).message}`);
    }
    return this.answerCard(text, atUserId, false, fromLabel);
  }

  /** 开一张流式卡片：先发"思考中"占位，返回 update/finish/fail 句柄（内部节流 patch） */
  async replyStream(chatId: string, opts?: ReplyOpts): Promise<ReplyStreamHandle | null> {
    if (!this.client) return null;
    let messageId: string | undefined;
    try {
      messageId = await this.sendContent(
        chatId,
        opts?.replyToMessageId,
        "interactive",
        this.answerCard("🤔 正在思考…", opts?.atUserId, true, opts?.fromLabel),
        opts?.inThread,
      );
    } catch (e) {
      this.opts.log("warn", `流式卡占位发送失败，回退一次性回复: ${(e as Error).message}`);
      return null;
    }
    if (!messageId) return null;

    // 自适应节流：起步 900ms；被飞书限流就退避(加大间隔)，顺利就慢慢恢复。合并突发帧。
    const MIN = 900;
    const MAX = 5000;
    let interval = MIN;
    let lastAt = 0;
    let latest = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    let chain: Promise<void> = Promise.resolve(); // 串行化所有 patch，保证最终卡一定停在定稿态

    const patchOnce = (text: string, running: boolean) =>
      this.client.im.message.patch({
        path: { message_id: messageId },
        // 定稿(running=false)才走富卡(可能含原生表格)；流式中途用普通卡，避免半截表格
        data: {
          content: running
            ? this.answerCard(text, opts?.atUserId, true, opts?.fromLabel)
            : this.richCard(text, opts?.atUserId, opts?.fromLabel),
        },
      });

    // 把一次中间帧刷新排进串行链：成功则缓降间隔、失败(尤其限流)则退避
    const enqueue = (text: string, running: boolean): Promise<void> => {
      chain = chain.then(async () => {
        try {
          await patchOnce(text, running);
          lastAt = Date.now();
          interval = Math.max(MIN, Math.round(interval * 0.85));
        } catch (e) {
          lastAt = Date.now();
          const rl = isFeishuRateLimit(e);
          interval = Math.min(MAX, Math.round(interval * (rl ? 2 : 1.4)));
          this.opts.log("warn", `流式卡 patch ${rl ? "被限流" : "失败"}，退避到 ${interval}ms: ${(e as Error).message}`);
        }
      });
      return chain;
    };

    return {
      update: (text: string) => {
        if (done) return;
        latest = text;
        const wait = interval - (Date.now() - lastAt);
        if (wait <= 0) {
          lastAt = Date.now(); // 乐观占位：突发多帧只发一帧、其余靠尾随定时器合并
          void enqueue(latest, true);
        } else if (!timer) {
          timer = setTimeout(() => {
            timer = undefined;
            if (!done) {
              lastAt = Date.now();
              void enqueue(latest, true);
            }
          }, wait);
        }
      },
      // 定稿是最重要的一帧：等掉链上待发的，再带退避重试最多 3 次，尽量落定
      finish: async (text: string) => {
        done = true;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        await chain.catch(() => {});
        await retry(() => patchOnce(text || latest, false), 3, (m) => this.opts.log("warn", m), "定稿流式卡");
      },
      fail: async (note?: string) => {
        done = true;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        await chain.catch(() => {});
        const body = (latest ? latest + "\n\n" : "") + `⚠️ ${note || "处理出错了"}`;
        await retry(() => patchOnce(body, false), 2, (m) => this.opts.log("warn", m), "出错流式卡");
      },
    };
  }

  /**
   * 读飞书云文档正文。首版只支持新版云文档(/docx/ 或 /docs/)，拉 raw_content 纯文本。
   * 拿不到(无权限/非协作者/类型不支持)就返回 undefined，让调用方优雅降级(不带文档内容继续答)。
   */
  async fetchDocContent(url: string): Promise<{ title?: string; text: string } | undefined> {
    if (!this.client) return undefined;
    const m = url.match(/\/(docx|docs|wiki|sheets|base)\/([A-Za-z0-9]+)/);
    if (!m) return undefined;
    let type = m[1]!;
    let token = m[2]!;
    try {
      // wiki 是"快捷方式"：先解析到底层真实对象(docx/sheet/bitable)，再按类型读
      if (type === "wiki") {
        const node = await this.resolveWikiNode(token);
        if (!node) return undefined;
        type = node.objType;
        token = node.objToken;
      }
      if (type === "docx" || type === "docs" || type === "doc") {
        const res: any = await this.client.docx.document.rawContent({
          path: { document_id: token },
          params: { lang: 0 },
        });
        const text: string = res?.data?.content ?? res?.content ?? "";
        return text ? { text: text.slice(0, 8000) } : undefined; // 截断，避免塞爆上下文
      }
      if (type === "sheets" || type === "sheet") return await this.readSpreadsheet(token);
      if (type === "base" || type === "bitable") return await this.readBitable(token);
      this.opts.log("info", `飞书文档类型 ${type} 暂不支持自动读取，已跳过`);
      return undefined;
    } catch (e) {
      this.opts.log("warn", `读飞书文档失败(${type}/${String(token).slice(0, 8)}…): ${(e as Error).message}`);
      return undefined;
    }
  }

  /** wiki 节点 → 底层真实对象(类型+token)。需 wiki 读权限且机器人在该知识库；失败返回 undefined。 */
  private async resolveWikiNode(token: string): Promise<{ objType: string; objToken: string } | undefined> {
    const r: any = await this.client!.request({
      method: "GET",
      url: "/open-apis/wiki/v2/spaces/get_node",
      params: { token, obj_type: "wiki" },
    });
    const node = r?.data?.node ?? r?.node;
    if (node?.obj_token && node?.obj_type) return { objType: node.obj_type, objToken: node.obj_token };
    return undefined;
  }

  /** 电子表格 → 取前几个工作表的单元格拼成 TSV 文本(截断防爆上下文)。需 sheets 读权限。 */
  private async readSpreadsheet(token: string): Promise<{ text: string } | undefined> {
    const meta: any = await this.client!.request({
      method: "GET",
      url: `/open-apis/sheets/v2/spreadsheets/${token}/metainfo`,
    });
    const sheets: any[] = meta?.data?.sheets ?? meta?.sheets ?? [];
    const parts: string[] = [];
    for (const sh of sheets.slice(0, 3)) {
      const sid = sh.sheetId ?? sh.sheet_id;
      if (!sid) continue;
      const vr: any = await this.client!.request({
        method: "GET",
        url: `/open-apis/sheets/v2/spreadsheets/${token}/values/${sid}`,
        params: { valueRenderOption: "ToString" },
      }).catch(() => null);
      const values: any[][] = vr?.data?.valueRange?.values ?? [];
      if (!values.length) continue;
      const rows = values
        .slice(0, 200)
        .map((row) => row.map((c) => (c == null ? "" : String(c))).join("\t"))
        .join("\n");
      parts.push(`# ${sh.title ?? sid}\n${rows}`);
    }
    const text = parts.join("\n\n").slice(0, 8000);
    return text ? { text } : undefined;
  }

  /** 多维表(bitable) → 取前几张表的记录拼成文本。需 bitable 读权限。 */
  private async readBitable(appToken: string): Promise<{ text: string } | undefined> {
    const fieldToStr = (v: any): string => {
      if (v == null) return "";
      if (typeof v === "object")
        return Array.isArray(v) ? v.map(fieldToStr).join(",") : (v.text ?? v.name ?? v.en_name ?? JSON.stringify(v));
      return String(v);
    };
    const t: any = await this.client!.request({
      method: "GET",
      url: `/open-apis/bitable/v1/apps/${appToken}/tables`,
      params: { page_size: 20 },
    });
    const tables: any[] = t?.data?.items ?? t?.items ?? [];
    const parts: string[] = [];
    for (const tb of tables.slice(0, 2)) {
      const tableId = tb.table_id;
      if (!tableId) continue;
      const rec: any = await this.client!.request({
        method: "GET",
        url: `/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/records`,
        params: { page_size: 50 },
      }).catch(() => null);
      const items: any[] = rec?.data?.items ?? [];
      const lines = items.slice(0, 50).map((it) => {
        const f = it.fields ?? {};
        return Object.keys(f)
          .map((k) => `${k}=${fieldToStr(f[k])}`)
          .join(" | ");
      });
      parts.push(`# ${tb.name ?? tableId}\n${lines.length ? lines.join("\n") : "(空表)"}`);
    }
    const text = parts.join("\n\n").slice(0, 8000);
    return text ? { text } : undefined;
  }

  onMessage(cb: (m: InboundMessage) => void): void {
    this.cb = cb;
  }

  onCardAction(cb: (requestId: string, decision: "allow" | "deny", operatorOpenId: string) => string): void {
    this.cardActionCb = cb;
  }

  onKnowledgeAction(cb: (id: string, action: "accept" | "dismiss", operatorOpenId: string) => string): void {
    this.knowledgeActionCb = cb;
  }

  /** 发送「操作按钮」卡片：文末挂若干按钮，点了把该按钮的 send 文本回灌进会话（value.kind=session-input）。 */
  async sendActionCard(
    chatId: string,
    text: string,
    buttons: { label: string; send: string }[],
    replyToMessageId?: string,
  ): Promise<boolean> {
    if (!this.client || !buttons.length) return false;
    const card = {
      config: { wide_screen_mode: true },
      elements: [
        ...(text.trim() ? [{ tag: "div", text: { tag: "lark_md", content: text } }] : []),
        {
          tag: "action",
          actions: buttons.slice(0, 5).map((b, i) => ({
            tag: "button",
            text: { tag: "plain_text", content: b.label.slice(0, 30) },
            type: i === 0 ? "primary" : "default",
            value: { kind: "session-input", chatId, send: b.send },
          })),
        },
      ],
    };
    try {
      await this.sendContent(chatId, replyToMessageId, "interactive", JSON.stringify(card));
      return true;
    } catch (e) {
      this.opts.log("warn", `操作按钮卡片发送失败: ${(e as Error).message}`);
      return false;
    }
  }

  /** 发送知识收件箱裁决卡片：采纳(写 CLAUDE.md)/忽略 两个按钮，value 携带 kind+id+action */
  async sendKnowledgeCard(chatId: string, knowledgeId: string, rule: string, source?: string): Promise<boolean> {
    if (!this.client) return false;
    const card = {
      config: { wide_screen_mode: true },
      header: { title: { tag: "plain_text", content: "📥 新规则候选 · 待裁决" }, template: "blue" },
      elements: [
        { tag: "div", text: { tag: "lark_md", content: `**规则**：${rule}` } },
        ...(source ? [{ tag: "note", elements: [{ tag: "plain_text", content: `来源：${source}` }] }] : []),
        {
          tag: "action",
          actions: [
            {
              tag: "button",
              text: { tag: "plain_text", content: "✅ 采纳（写入 CLAUDE.md）" },
              type: "primary",
              value: { kind: "knowledge", id: knowledgeId, action: "accept" },
            },
            {
              tag: "button",
              text: { tag: "plain_text", content: "🗑 忽略" },
              type: "default",
              value: { kind: "knowledge", id: knowledgeId, action: "dismiss" },
            },
          ],
        },
        { tag: "note", elements: [{ tag: "plain_text", content: "仅主人点击有效 · 也可在桌面收件箱里改文字后再采纳" }] },
      ],
    };
    try {
      await this.sendContent(chatId, undefined, "interactive", JSON.stringify(card));
      return true;
    } catch (e) {
      this.opts.log("warn", `知识卡片发送失败: ${(e as Error).message}`);
      return false;
    }
  }

  /** 发送工具审批交互卡片：允许/拒绝按钮，value 携带 requestId+decision */
  async sendPermissionCard(chatId: string, requestId: string, title: string, detail: string): Promise<boolean> {
    if (!this.client) return false;
    const card = {
      config: { wide_screen_mode: true },
      header: { title: { tag: "plain_text", content: title }, template: "orange" },
      elements: [
        { tag: "div", text: { tag: "lark_md", content: detail } },
        {
          tag: "action",
          actions: [
            {
              tag: "button",
              text: { tag: "plain_text", content: "✅ 允许一次" },
              type: "primary",
              value: { requestId, decision: "allow" },
            },
            {
              tag: "button",
              text: { tag: "plain_text", content: "❌ 拒绝" },
              type: "danger",
              value: { requestId, decision: "deny" },
            },
          ],
        },
        {
          tag: "note",
          elements: [{ tag: "plain_text", content: "仅主人的点击有效 · 100 秒未处理自动拒绝" }],
        },
      ],
    };
    try {
      const messageId = await this.sendContent(chatId, undefined, "interactive", JSON.stringify(card));
      if (messageId) this.permCards.set(requestId, { messageId, title, detail });
      return true;
    } catch (e) {
      this.opts.log("warn", `审批卡片发送失败: ${(e as Error).message}`);
      return false;
    }
  }

  /** 裁决/超时后把审批卡更新成已决状态：换成绿色/红色头、去掉按钮、底部标注结果。失败静默(不影响审批)。 */
  async updatePermissionCard(requestId: string, state: "allow" | "deny" | "timeout"): Promise<void> {
    const meta = this.permCards.get(requestId);
    if (!meta || !this.client) return;
    this.permCards.delete(requestId);
    const label =
      state === "allow" ? "✅ 主人已允许" : state === "deny" ? "❌ 主人已拒绝" : "⏱ 超时未处理，已自动拒绝";
    const template = state === "allow" ? "green" : "red";
    const card = {
      config: { wide_screen_mode: true },
      header: { title: { tag: "plain_text", content: meta.title }, template },
      elements: [
        { tag: "div", text: { tag: "lark_md", content: meta.detail } },
        { tag: "note", elements: [{ tag: "plain_text", content: label }] },
      ],
    };
    try {
      await this.client.im.message.patch({
        path: { message_id: meta.messageId },
        data: { content: JSON.stringify(card) },
      });
    } catch (e) {
      this.opts.log("warn", `更新审批卡状态失败: ${(e as Error).message}`);
    }
  }

  /** 用手机号/邮箱查 open_id（需通讯录权限 contact:user.id:readonly） */
  async lookupOpenId(
    mobile?: string,
    email?: string,
  ): Promise<Array<{ label: string; openId: string }>> {
    if (!this.client) throw new Error("飞书未连接");
    const mobiles = mobile ? [mobile.trim()] : [];
    const emails = email ? [email.trim()] : [];
    if (mobiles.length === 0 && emails.length === 0) return [];
    const resp: any = await this.client.request({
      method: "POST",
      url: "/open-apis/contact/v3/users/batch_get_id",
      params: { user_id_type: "open_id" },
      data: { mobiles, emails },
    });
    const list: any[] = resp?.data?.user_list ?? resp?.user_list ?? [];
    return list
      .filter((u) => u?.user_id)
      .map((u) => ({ label: u.mobile ?? u.email ?? u.user_id, openId: u.user_id }));
  }
}
