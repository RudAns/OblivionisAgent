import { randomUUID } from "node:crypto";
import spawn from "cross-spawn";
import type { ChildProcess } from "node:child_process";
import { join } from "node:path";
import { homedir } from "node:os";
import type { ClaudeStreamEvent, SessionStatus } from "@oblivionis/shared";
import { isResult, isAssistant, assistantText, assistantTools } from "@oblivionis/shared";

// B2 逐工具进度：工具名 → 友好中文(在流式卡上显示"正在 运行命令…")
const TOOL_LABEL: Record<string, string> = {
  Bash: "运行命令",
  Read: "读取文件",
  Write: "写文件",
  Edit: "改文件",
  MultiEdit: "改文件",
  NotebookEdit: "改 Notebook",
  Glob: "查找文件",
  Grep: "搜索代码",
  WebFetch: "抓取网页",
  WebSearch: "联网搜索",
  Task: "调度子代理",
  Agent: "调度子代理",
};
const toolLabel = (n: string): string => TOOL_LABEL[n] ?? n;
import { sessionArgs } from "./session-path.js";

/** 审批请求的上下文（spawn 时经 env 传给 MCP 审批进程，卡片据此发到来源群） */
export interface PermCtxLite {
  nodeId: string;
  nodeLabel?: string;
  chatId?: string;
  senderId?: string;
  senderName?: string;
}

/** 大数字格式化：849000 -> 849k，1230000 -> 1.23M */
function fmtTokens(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(2) + "M";
  if (n >= 1_000) return (n / 1_000).toFixed(n >= 100_000 ? 0 : 1) + "k";
  return String(n);
}

export interface ClaudeSessionOptions {
  nodeId: string;
  /** 节点显示名（用于日志/花费展示） */
  label?: string;
  /** 已知运行会话 UUID（--resume）；fork 模式下首次为空，运行后捕获并回填 */
  sessionId?: string;
  /** fork 来源会话 UUID（如"角色管线"开发会话）：首次 `--resume <base> --fork-session` */
  baseSessionId?: string;
  binPath: string;
  cwd: string;
  model?: string;
  permissionMode: string;
  appendSystemPrompt?: string;
  includePartialMessages: boolean;
  extraArgs: string[];
  /** 敏感操作飞书审批：true 时挂 MCP 审批工具（--permission-prompt-tool） */
  approval?: boolean;
  /** bridge WS 端口（审批 MCP 进程回连用） */
  wsPort?: number;
  onEvent: (e: ClaudeStreamEvent) => void;
  onStatus: (s: SessionStatus) => void;
  /** 发现/分配会话 id 时回调（fork 出新 id 或自动生成时），用于持久化到配置 */
  onSessionId: (id: string) => void;
  /** 一次运行完成时回报花费/用量（成本看板记账用） */
  onCost?: (rec: { cost: number; turns: number; durationMs: number; ctxTokens: number; outTokens: number; model?: string }) => void;
  log: (level: "info" | "warn" | "error", msg: string) => void;
}

interface Job {
  text: string;
  /** 本次运行的权限模式覆盖（按@消息的发送者是主人/访客而定） */
  permissionMode?: string;
  /** 本次运行追加的 system prompt（访客护栏等），覆盖节点默认 */
  appendSystemPrompt?: string;
  /** 审批上下文（卡片发到来源群） */
  permCtx?: PermCtxLite;
  /** 增量回调：每出现一段新的 assistant 文本就回传累计文本（用于飞书流式卡片） */
  onText?: (acc: string) => void;
  /** 本次运行额外注入的环境变量（只对这一次 spawn 生效；如循环节点的 DOC_FIRST_GATE_BYPASS） */
  extraEnv?: Record<string, string>;
  resolve: (finalText: string) => void;
  reject: (err: Error) => void;
}

/**
 * 一个 Claude 会话节点对应一个 ClaudeSession。
 * 每条入站消息 = 一次 `claude -p ... --resume <id>` 子进程调用（串行排队，一次一条）。
 *
 * 关键：这是"遥控官方 CLI"(路径 B)，用的是本机订阅登录态(OAuth)，不是 API Key。
 */
export class ClaudeSession {
  private queue: Job[] = [];
  private busy = false;
  private active: ChildProcess | null = null;
  /** 当前运行会话 id；fork 模式首次为空，捕获后填上 */
  private runningSessionId: string | undefined;

  constructor(private opts: ClaudeSessionOptions) {
    this.runningSessionId = opts.sessionId;
  }

  /** 决定本次运行的会话参数：已知会话→resume；否则有 base→fork；都没有→生成新 id */
  private sessionFlags(): string[] {
    if (this.runningSessionId) return sessionArgs(this.opts.cwd, this.runningSessionId);
    if (this.opts.baseSessionId) return ["--resume", this.opts.baseSessionId, "--fork-session"];
    const id = randomUUID();
    this.runningSessionId = id;
    this.opts.onSessionId(id);
    return ["--session-id", id];
  }

  /** 入队一条消息，返回最终回复文本。permissionMode / appendSystemPrompt 可按本次发送者覆盖 */
  send(
    text: string,
    permissionMode?: string,
    appendSystemPrompt?: string,
    permCtx?: PermCtxLite,
    onText?: (acc: string) => void,
    extraEnv?: Record<string, string>,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      this.queue.push({ text, permissionMode, appendSystemPrompt, permCtx, onText, extraEnv, resolve, reject });
      void this.pump();
    });
  }

  /** 没在跑、队列也空 */
  isIdle(): boolean {
    return !this.busy && this.queue.length === 0;
  }

  private idleWaiters: Array<() => void> = [];
  /** 跑完当前及排队的所有消息后回调一次(已空闲则立即回调) */
  whenIdle(cb: () => void): void {
    if (this.isIdle()) cb();
    else this.idleWaiters.push(cb);
  }

  /** 中断当前运行 */
  interrupt(): void {
    if (this.active) {
      this.active.kill();
      this.active = null;
    }
  }

  private async pump(): Promise<void> {
    if (this.busy) return;
    const job = this.queue.shift();
    if (!job) return;
    this.busy = true;
    this.opts.onStatus("running");
    try {
      const finalText = await this.runOnce(job.text, job.permissionMode, job.appendSystemPrompt, job.permCtx, job.onText, job.extraEnv);
      job.resolve(finalText);
      this.opts.onStatus("idle");
    } catch (err) {
      this.opts.onStatus("error");
      job.reject(err instanceof Error ? err : new Error(String(err)));
    } finally {
      this.busy = false;
      if (this.queue.length === 0) {
        const ws = this.idleWaiters.splice(0);
        for (const w of ws) {
          try {
            w();
          } catch {
            /* ignore */
          }
        }
      }
      void this.pump();
    }
  }

  private buildArgs(permissionMode: string, appendSystemPrompt?: string): string[] {
    const o = this.opts;
    const append = appendSystemPrompt ?? o.appendSystemPrompt;
    return [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose", // stream-json 必须配 --verbose
      ...(o.includePartialMessages ? ["--include-partial-messages"] : []),
      ...this.sessionFlags(),
      ...(o.model ? ["--model", o.model] : []),
      "--permission-mode",
      permissionMode,
      ...(append ? ["--append-system-prompt", append] : []),
      // 飞书审批：挂上 MCP 审批工具，需要授权的工具调用会先发卡片问主人。
      // ⚠ 仅当本回合不是 bypassPermissions 时才挂——主人(permissionMode=bypassPermissions)本就免审，
      // 而 ask 规则 + permission-prompt-tool 会盖过 bypass，导致主人也被弹审批卡(且会卡 100s 等审批)。
      // 审批卡是给「访客敏感操作」兜底的，主人不该审自己。
      ...(o.approval && permissionMode !== "bypassPermissions"
        ? [
            "--mcp-config",
            join(homedir(), ".oblivionis", "perm-mcp.json"),
            "--permission-prompt-tool",
            "mcp__oblivionis_perm__approve",
            // 把 Bash/Write/Edit 等改动类工具强制成"询问"→走审批卡；压过全局 settings 的 allow(*)
            "--settings",
            join(homedir(), ".oblivionis", "fork-settings.json"),
          ]
        : []),
      ...o.extraArgs,
    ];
  }

  private runOnce(
    text: string,
    permissionMode?: string,
    appendSystemPrompt?: string,
    permCtx?: PermCtxLite,
    onText?: (acc: string) => void,
    extraEnv?: Record<string, string>,
  ): Promise<string> {
    const o = this.opts;
    const args = this.buildArgs(permissionMode ?? o.permissionMode, appendSystemPrompt);
    o.log("info", `[${o.nodeId}] claude ${args.join(" ")} (cwd=${o.cwd})`);

    return new Promise<string>((resolve, reject) => {
      // 基础环境 + 审批上下文（仅 approval 时）+ 本次调用额外注入的环境变量（循环节点等）
      const baseEnv: NodeJS.ProcessEnv = o.approval
        ? {
            ...process.env,
            OBLIVIONIS_PERM_CTX: JSON.stringify(permCtx ?? { nodeId: o.nodeId, nodeLabel: o.label }),
            OBLIVIONIS_WS_PORT: String(o.wsPort ?? 8920),
          }
        : { ...process.env };
      const spawnEnv = extraEnv ? { ...baseEnv, ...extraEnv } : baseEnv;
      // prompt 走 stdin，彻底规避 Windows 命令行引号/转义问题
      const child = spawn(o.binPath, args, {
        cwd: o.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        env: spawnEnv,
      });
      this.active = child;

      // 空闲超时：长时间无任何输出=判定卡死(等鉴权/网络/挂起)，中断报错，避免该节点队列永久 stall。
      // 用空闲(每次有输出就重置)而非总时长，长但有进度的正常任务不会被误杀。
      let idleTimer: ReturnType<typeof setTimeout>;
      const resetIdle = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          try {
            child.kill();
          } catch {
            /* ignore */
          }
          reject(new Error("claude 长时间无响应(>4min)，已中断"));
        }, 240_000);
      };
      resetIdle();

      let finalText: string | undefined;
      let streamAcc = ""; // 流式增量：累计 assistant 文本，喂给 onText
      let stdoutBuf = "";
      let stderrBuf = "";

      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        resetIdle();
        stdoutBuf += chunk;
        let nl: number;
        while ((nl = stdoutBuf.indexOf("\n")) >= 0) {
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (!line) continue;
          let evt: ClaudeStreamEvent;
          try {
            evt = JSON.parse(line) as ClaudeStreamEvent;
          } catch {
            o.log("warn", `[${o.nodeId}] 非 JSON 输出: ${line.slice(0, 200)}`);
            continue;
          }
          o.onEvent(evt);
          // 流式：每出现一段 assistant 文本就累计并回传（飞书流式卡片据此实时刷新）
          if (onText && isAssistant(evt)) {
            const t = assistantText(evt);
            if (t) {
              streamAcc += (streamAcc ? "\n\n" : "") + t;
              try {
                onText(streamAcc);
              } catch {
                /* 回调不影响主流程 */
              }
            } else {
              // B2 逐工具进度：本段没有新文本但调了工具 → 显示一行临时进度
              //（下次有文本/定稿就被替换，不会留在最终回复里）
              const tools = assistantTools(evt);
              if (tools.length) {
                try {
                  onText(
                    streamAcc +
                      (streamAcc ? "\n\n" : "") +
                      `🔧 正在 ${[...new Set(tools.map(toolLabel))].join("、")}…`,
                  );
                } catch {
                  /* 回调不影响主流程 */
                }
              }
            }
          }
          // fork 模式：捕获 claude 分配的新会话 id（首次出现即回填持久化）
          if (!this.runningSessionId) {
            const sid = (evt as { session_id?: unknown }).session_id;
            if (typeof sid === "string" && sid) {
              this.runningSessionId = sid;
              o.onSessionId(sid);
            }
          }
          if (isResult(evt)) {
            finalText = evt.result ?? "";
            if (evt.is_error) {
              o.log("error", `[${o.nodeId}] result 错误: ${evt.subtype}`);
            }
            // 本条花费/token：上下文 = 直输入 + 缓存新建 + 缓存读（这就是每条加载的体量）
            const u = (evt as { usage?: Record<string, number> }).usage ?? {};
            const cin = u.input_tokens ?? 0;
            const cc = u.cache_creation_input_tokens ?? 0;
            const cr = u.cache_read_input_tokens ?? 0;
            const out = u.output_tokens ?? 0;
            const ctx = cin + cc + cr;
            const cost = (evt as { total_cost_usd?: number }).total_cost_usd ?? 0;
            const turns = (evt as { num_turns?: number }).num_turns ?? 1;
            o.log(
              "info",
              `💰 [${o.label ?? o.nodeId}] $${cost.toFixed(4)} · 上下文 ${fmtTokens(ctx)}(缓存读 ${fmtTokens(cr)}/新建 ${fmtTokens(cc)}/直输 ${fmtTokens(cin)}) · 输出 ${fmtTokens(out)} · ${turns}轮`,
            );
            o.onCost?.({
              cost,
              turns,
              durationMs: (evt as { duration_ms?: number }).duration_ms ?? 0,
              ctxTokens: ctx,
              outTokens: out,
              model: o.model,
            });
          }
        }
      });

      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        stderrBuf += chunk;
      });

      child.on("error", (err) => {
        clearTimeout(idleTimer);
        this.active = null;
        reject(new Error(`spawn claude 失败: ${err.message}（binPath=${o.binPath}）`));
      });

      child.on("close", (code) => {
        clearTimeout(idleTimer);
        this.active = null;
        if (stderrBuf.trim()) o.log("warn", `[${o.nodeId}] stderr: ${stderrBuf.trim().slice(0, 500)}`);
        if (finalText !== undefined) {
          resolve(finalText);
        } else if (code === 0) {
          resolve("");
        } else {
          reject(new Error(`claude 退出码 ${code}，且未收到 result 事件`));
        }
      });

      // 写入 prompt 后关闭 stdin
      child.stdin?.write(text);
      child.stdin?.end();
    });
  }
}
