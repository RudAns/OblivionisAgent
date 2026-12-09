import { WebSocketServer, WebSocket } from "ws";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import type { ClientMessage, BridgeMessage, AuditEntry } from "@oblivionis/shared";
import type { ConfigStore } from "./config-store.js";
import type { Hub } from "./hub.js";
import type { Logger } from "./logger.js";
import type { SessionManager } from "./claude/session-manager.js";
import type { PtyManager } from "./pty/pty-manager.js";
import { listSessions } from "./claude/session-listing.js";

/** 图的"会话相关指纹"：忽略坐标/标签，只看 id/kind/data 与连线 + 全局 claude 配置(binPath/forkModel 等)，用于判断是否需要重建会话 */
function materialGraph(cfg: { claude?: unknown; graph: { nodes: Array<{ id: string; kind: string; data: unknown }>; edges: Array<{ source: string; target: string }> } }): string {
  const nodes = cfg.graph.nodes
    .map((n) => ({ id: n.id, kind: n.kind, data: n.data }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const edges = cfg.graph.edges
    .map((e) => ({ s: e.source, t: e.target }))
    .sort((a, b) => (a.s + a.t < b.s + b.t ? -1 : 1));
  return JSON.stringify({ claude: cfg.claude, nodes, edges });
}

/**
 * 哪些会话节点的"实质内容"变了：节点自身 data、或与它相连的边(人格/技能/路由等)。
 * 全局 claude 配置(binPath/forkModel…)变了 → undefined = 全部。
 */
export function isTrustedOrigin(origin: string | undefined): boolean {
  if (!origin) return true; // 非浏览器客户端
  try {
    const u = new URL(origin);
    if (u.protocol === "tauri:") return true;
    return ["tauri.localhost", "localhost", "127.0.0.1"].includes(u.hostname);
  } catch {
    return false; // "null"(file:// / sandbox iframe)等一律拒
  }
}

export function changedNodes(
  before: { claude?: unknown; graph: { nodes: Array<{ id: string; data: unknown }>; edges: Array<{ source: string; target: string }> } },
  after: typeof before,
): Set<string> | undefined {
  if (JSON.stringify(before.claude) !== JSON.stringify(after.claude)) return undefined;
  const sig = (cfg: typeof before) => {
    const m = new Map<string, string>();
    for (const n of cfg.graph.nodes) {
      const links = cfg.graph.edges
        .filter((e) => e.source === n.id || e.target === n.id)
        .map((e) => `${e.source}>${e.target}`)
        .sort();
      m.set(n.id, JSON.stringify([n.data, links]));
    }
    return m;
  };
  const a = sig(before);
  const b = sig(after);
  const out = new Set<string>();
  for (const id of new Set([...a.keys(), ...b.keys()])) if (a.get(id) !== b.get(id)) out.add(id);
  // 人格/技能等节点的内容变了，影响的是连着它的会话 → 把边的另一端也算上
  for (const e of [...before.graph.edges, ...after.graph.edges]) {
    if (out.has(e.source)) out.add(e.target);
    if (out.has(e.target)) out.add(e.source);
  }
  return out;
}

export interface ServerDeps {
  store: ConfigStore;
  hub: Hub;
  log: Logger;
  sessions: SessionManager;
  ptys: PtyManager;
  /** 返回最近一次飞书状态（新连接时下发） */
  getFeishuStatus: () => BridgeMessage;
  feishuConnect: () => void;
  feishuDisconnect: () => void;
  feishuSet: (appId: string, appSecret: string, domain: "feishu" | "lark") => void;
  lookupOpenId: (
    mobile?: string,
    email?: string,
  ) => Promise<Array<{ label: string; openId: string }>>;
  /** 读取审计历史 */
  getAudit: () => AuditEntry[];
  /** 各会话节点的近期转录（连接时回放给 GUI） */
  getTranscripts: () => Record<string, import("@oblivionis/shared").ClaudeStreamEvent[]>;
  /** 最近一次订阅用量快照（连接时下发） */
  getUsage: () => import("@oblivionis/shared").UsageSnapshot | null;
  /** 成本看板汇总（连接时下发） */
  getCost: () => import("@oblivionis/shared").CostSnapshot;
  /** 确保节点人格文件存在（无则播种），返回路径 */
  ensureSoul: (nodeId: string) => { path: string; created: boolean };
  /** 确保技能节点文件(SKILL.md)存在（无则播种），返回路径 */
  ensureSkill: (nodeId: string) => { path: string; created: boolean };
  /** 确保子代理定义(~/.claude/agents/)存在（无则播种），返回路径 */
  ensureSubagent: (nodeId: string) => { path: string; created: boolean };
  /** 确保某群 GROUP.md 存在，返回路径 */
  ensureGroupMemory: (chatId: string) => string;
  /** 知识收件箱 */
  knowledge: import("./knowledge-store.js").KnowledgeStore;
  /** 工具权限审批中枢 */
  permBroker: import("./perm/permission-broker.js").PermissionBroker;
  /** 手动「跑一次」某个循环节点（从初始任务 prompt 开始） */
  runLoop: (nodeId: string) => void;
  /** 强制中断某个正在运行的循环 */
  stopLoop: (nodeId: string) => void;
  /** 继续某个循环：直接用「继续语」往下接着跑 */
  continueLoop: (nodeId: string) => void;
  /** 配置(graph)被 GUI 改写后回调 */
  onConfigChanged: () => void;
  /** 干跑路由(含意图分类)，返回 route-test-result，不真发飞书/不真跑会话 */
  routeTest: (chatId: string, text: string) => Promise<BridgeMessage>;
  /** 人格重锚定：保留 fork 历史，静默跑一轮 primer 让最近一轮覆盖旧口吻惯性。
   *  nodeId 可传人格节点(重锚它连着的所有会话)或单个会话节点 */
  reinjectSoul: (nodeId: string) => Promise<{ ok: boolean; reason?: string; count?: number }>;
}

/**
 * 本地 WebSocket 控制面：GUI(Tauri 前端) <-> Bridge。
 * - 新连接推送当前配置。
 * - Hub 上的所有 BridgeMessage 广播给全部前端。
 */
export class ControlServer {
  private wss: WebSocketServer | null = null;
  private clients = new Set<WebSocket>();

  constructor(private port: number, private deps: ServerDeps) {}

  start(): void {
    this.wss = new WebSocketServer({
      host: "127.0.0.1",
      port: this.port,
      // 防跨站 WebSocket 劫持(CSWSH)：浏览器对 WS 不做同源限制，任意网页都能 new WebSocket("ws://127.0.0.1:8920")
      // 读走配置/转录、改 claude.binPath 达成 RCE。浏览器发起的连接必带 Origin → 只放行本 App 的 webview
      // (tauri.localhost / tauri:// / 本机 dev server)；Node 进程(审批 MCP 等)不带 Origin，照常放行。
      verifyClient: (info: { origin?: string }) => isTrustedOrigin(info.origin),
    });
    this.wss.on("connection", (ws) => {
      this.clients.add(ws);
      this.send(ws, { type: "config", config: this.deps.store.get() });
      this.send(ws, this.deps.getFeishuStatus());
      this.send(ws, { type: "audit-history", items: this.deps.getAudit() });
      this.send(ws, { type: "transcript-history", histories: this.deps.getTranscripts() });
      const u = this.deps.getUsage();
      if (u) this.send(ws, { type: "usage-status", ...u });
      this.send(ws, { type: "cost-summary", ...this.deps.getCost() });
      this.send(ws, { type: "knowledge-inbox", items: this.deps.knowledge.all() });
      ws.on("message", (raw) => {
        // 单条消息处理出错(如 set-config 的 zod 校验抛错)只记日志，别把整个引擎打挂
        try {
          this.onClientMessage(raw.toString(), ws);
        } catch (e) {
          this.deps.log.error(`处理 WS 消息失败: ${(e as Error).message}`);
        }
      });
      ws.on("close", () => this.clients.delete(ws));
      ws.on("error", () => this.clients.delete(ws));
    });

    // 把 Hub 的广播转发给所有前端
    this.deps.hub.onBridge((msg) => this.broadcast(msg));

    this.deps.log.info(`控制面 WebSocket 监听 ws://127.0.0.1:${this.port}`);
  }

  private onClientMessage(text: string, ws: WebSocket): void {
    let msg: ClientMessage;
    try {
      msg = JSON.parse(text) as ClientMessage;
    } catch {
      this.deps.log.warn(`收到非法 WS 消息: ${text.slice(0, 120)}`);
      return;
    }
    const { store, sessions, ptys, hub, log, onConfigChanged } = this.deps;

    switch (msg.type) {
      case "get-config":
        hub.broadcast({ type: "config", config: store.get() });
        break;
      case "set-config": {
        const prevCfg = store.get();
        const before = materialGraph(prevCfg);
        store.save(msg.config);
        const after = materialGraph(store.get());
        // 仅当会话相关内容(cwd/sessionId/base/model/权限/路由等)变化才重建会话，且只动变了的节点；
        // 纯布局(拖动节点)等自动保存不打断正在运行的会话。
        if (before !== after) sessions.invalidate(changedNodes(prevCfg, store.get()));
        onConfigChanged();
        hub.broadcast({ type: "config", config: store.get() });
        break;
      }
      case "set-claude-theme": {
        // 切换 App 主题时顺手把 Claude 终端主题也写进 ~/.claude/settings.json，
        // 这样之后新开的终端里 claude 的 diff/语法配色跟着深/浅。保留其它设置项。
        try {
          const file = join(homedir(), ".claude", "settings.json");
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
          } catch {
            /* 不存在/损坏 → 从空对象起 */
          }
          if (json.theme !== msg.theme) {
            json.theme = msg.theme;
            mkdirSync(dirname(file), { recursive: true });
            writeFileSync(file, JSON.stringify(json, null, 2));
            log.info(`已同步 Claude 终端主题: ${msg.theme}`);
          }
        } catch (e) {
          log.warn(`同步 Claude 主题失败: ${(e as Error).message}`);
        }
        break;
      }
      case "feishu-set":
        this.deps.feishuSet(msg.appId, msg.appSecret, msg.domain);
        break;
      case "feishu-connect":
        this.deps.feishuConnect();
        break;
      case "feishu-disconnect":
        this.deps.feishuDisconnect();
        break;
      case "list-sessions":
        hub.broadcast({ type: "sessions", cwd: msg.cwd, items: listSessions(msg.cwd) });
        break;
      case "get-audit":
        hub.broadcast({ type: "audit-history", items: this.deps.getAudit() });
        break;
      case "ensure-soul": {
        const r = this.deps.ensureSoul(msg.nodeId);
        hub.broadcast({ type: "soul-path", nodeId: msg.nodeId, path: r.path, created: r.created });
        break;
      }
      case "ensure-skill": {
        const r = this.deps.ensureSkill(msg.nodeId);
        hub.broadcast({ type: "open-file", path: r.path });
        break;
      }
      case "ensure-subagent": {
        const r = this.deps.ensureSubagent(msg.nodeId);
        hub.broadcast({ type: "open-file", path: r.path });
        break;
      }
      case "ensure-group-memory": {
        const p = this.deps.ensureGroupMemory(msg.chatId);
        hub.broadcast({ type: "open-file", path: p });
        break;
      }
      case "permission-request": {
        // 来自 MCP 审批进程：挂给 broker(发飞书卡片等主人)，决定后定向回当前连接
        void this.deps.permBroker
          .request(msg.requestId, msg.toolName, msg.input, msg.ctx)
          .then((r) =>
            this.send(ws, { type: "permission-response", requestId: msg.requestId, ...r }),
          );
        break;
      }
      case "knowledge-decide": {
        const item = this.deps.knowledge.decide(msg.id, msg.action, msg.editedRule);
        if (item) {
          log.info(
            `知识收件箱: ${msg.action === "accept" ? "采纳" : "抛弃"}「${item.rule.slice(0, 40)}」${
              msg.action === "accept" ? ` → ${item.cwd}\\CLAUDE.md` : ""
            }`,
          );
        }
        hub.broadcast({ type: "knowledge-inbox", items: this.deps.knowledge.all() });
        break;
      }
      case "prepare-fork":
        void sessions
          .prepareGuestFork(msg.nodeId)
          .catch((e) => log.error(`刷新快照失败: ${e.message}`));
        break;
      case "run-loop":
        this.deps.runLoop(msg.nodeId);
        break;
      case "stop-loop":
        this.deps.stopLoop(msg.nodeId);
        break;
      case "continue-loop":
        this.deps.continueLoop(msg.nodeId);
        break;
      case "reinject-soul":
        void this.deps
          .reinjectSoul(msg.nodeId)
          .then((r) =>
            r.ok
              ? log.info(`✅ 已重锚人格到 ${r.count ?? 1} 个会话(保留记忆)——之后按新人格说话`)
              : log.warn(`⚠️ 重锚人格未执行：${r.reason ?? ""}`),
          )
          .catch((e) => log.error(`重锚人格失败: ${e.message}`));
        break;
      case "lookup-openid":
        this.deps
          .lookupOpenId(msg.mobile, msg.email)
          .then((items) => hub.broadcast({ type: "openid-result", items }))
          .catch((e) =>
            hub.broadcast({ type: "openid-result", items: [], error: (e as Error).message }),
          );
        break;
      case "send-to-session":
        // GUI 测试框＝飞书侧的一条消息，同样走 fork 分身（不碰开发会话 base）
        void sessions
          .send(msg.nodeId, msg.text)
          .catch((e) => log.error(`手动发送失败: ${e.message}`));
        break;
      case "route-test":
        // 干跑：只跑路由+意图分类看命中哪条链路，不真发飞书、不真跑会话
        void this.deps.routeTest(msg.chatId, msg.text).then((r) => this.send(ws, r));
        break;
      case "pty-open":
        void ptys.open(msg.nodeId);
        break;
      case "pty-input":
        ptys.input(msg.ptyId, msg.data);
        break;
      case "pty-resize":
        ptys.resize(msg.ptyId, msg.cols, msg.rows);
        break;
      case "pty-close":
        ptys.close(msg.ptyId);
        break;
      default:
        log.warn(`未知 WS 消息类型: ${(msg as { type: string }).type}`);
    }
  }

  private send(ws: WebSocket, msg: BridgeMessage): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  broadcast(msg: BridgeMessage): void {
    const data = JSON.stringify(msg);
    for (const ws of this.clients) {
      if (ws.readyState === WebSocket.OPEN) ws.send(data);
    }
  }

  stop(): void {
    this.wss?.close();
  }
}
