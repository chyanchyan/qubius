import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import {
  clampCols,
  clampRows,
  MAX_INPUT_CHARS,
  type PtyExit,
  type TerminalCloseOptions,
  type TerminalManager,
  type TerminalOpenInput,
  type TerminalServerMessage,
} from "./terminal.js";

/**
 * 开发机命令行的 HTTP 传输层。
 *
 * 不用 WebSocket：公网/局域网入口都套了一层 HTTP Basic 认证，而 Safari 在
 * WebSocket 握手时不会带缓存的 Basic 凭据，iPhone 上会直接连不上。改成
 * 「SSE 输出 + 普通 POST 输入」后，所有请求都是普通 HTTP，Basic 认证照常生效。
 *
 * 接口：
 * - POST   /api/terminal                 创建 PTY，返回 `{ id, shell, cwd }`
 * - GET    /api/terminal/<id>/stream     SSE 输出（data/exit）
 * - POST   /api/terminal/<id>/input      body `{ data }`
 * - POST   /api/terminal/<id>/resize     body `{ cols, rows }`
 * - DELETE /api/terminal/<id>            结束 PTY
 */

const DEFAULT_CREATE_TIMEOUT_MS = 30_000;
const DEFAULT_KEEPALIVE_MS = 15_000;
/** 与 http.ts 的 CSP 保持一致；终端本身只是纯文本流，不需要额外来源。 */
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: http: https:",
  "font-src 'self' data:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join("; ");
/** 浏览器还没打开 SSE 时的缓冲上限；防止 shell 启动时刷屏占满内存。 */
const MAX_PENDING_CHARS = 256 * 1024;
/**
 * SSE 发送缓冲超过这个字节数就暂停读取 PTY，等 drain 再恢复。
 * 不设上限时，手机网络慢或标签页被节流，`yes`/`cat 大文件` 会把服务端内存撑爆。
 */
const DEFAULT_HIGH_WATER_BYTES = 1024 * 1024;

interface Entry {
  session: ReturnType<TerminalManager["open"]>;
  stream?: ServerResponse;
  pending: string[];
  pendingChars: number;
  exit?: PtyExit;
  attachTimer?: NodeJS.Timeout;
  /** 因背压暂停时记下等待 drain 的流，换流或关闭时据此恢复/解绑。 */
  pausedOn?: ServerResponse;
}

/**
 * cwd 是否等于目标目录或落在它下面。Windows 路径大小写不敏感，比较前统一
 * 折叠；resolve 会去掉末尾分隔符，避免 `/a/b/` 判成不在 `/a/b` 下。
 */
export function pathWithin(cwd: string, dir: string): boolean {
  const fold = (value: string) => (process.platform === "win32" ? value.toLowerCase() : value);
  const target = fold(path.resolve(dir));
  const candidate = fold(path.resolve(cwd));
  if (candidate === target) return true;
  return candidate.startsWith(target.endsWith(path.sep) ? target : `${target}${path.sep}`);
}

export interface TerminalControllerOptions {
  /** 是否允许创建新终端；设置页保存后可以运行时切换。默认开启。 */
  enabled?: boolean;
  /** 创建后多久还没人订阅输出就回收，避免断网留下孤儿 PTY。 */
  createTimeoutMs?: number;
  /** SSE 心跳，防止中间代理因为长时间无数据而断开。 */
  keepAliveMs?: number;
  /** 发送缓冲超过多少字节时暂停 PTY 输出。 */
  highWaterBytes?: number;
}

export class TerminalController {
  private readonly entries = new Map<string, Entry>();
  private enabledState: boolean;

  constructor(
    private readonly manager: TerminalManager,
    private readonly options: TerminalControllerOptions = {},
  ) {
    this.enabledState = options.enabled !== false;
  }

  get enabled(): boolean {
    return this.enabledState;
  }

  /** 设置页切换命令行页开关；关闭时结束所有正在运行的终端。 */
  setEnabled(enabled: boolean): void {
    this.enabledState = enabled;
    if (!enabled) this.closeAll();
  }

  get size(): number {
    return this.entries.size;
  }

  create(input: TerminalOpenInput = {}): {
    id: string;
    shell: string;
    cwd: string;
  } {
    const session = this.manager.open(input);
    const id = randomUUID();
    const entry: Entry = { session, pending: [], pendingChars: 0 };
    this.entries.set(id, entry);

    // 监听在创建时就挂上：shell 的启动提示符可能早于浏览器打开 SSE。
    session.onData((data) => {
      if (entry.stream) {
        writeFrame(entry.stream, { type: "data", data });
        this.applyBackpressure(entry);
        return;
      }
      if (entry.pendingChars < MAX_PENDING_CHARS) {
        entry.pending.push(data);
        entry.pendingChars += data.length;
      }
    });
    session.onExit((exit) => {
      entry.exit = exit;
      if (entry.stream) {
        writeFrame(entry.stream, {
          type: "exit",
          exitCode: exit.exitCode,
          ...(exit.signal !== undefined ? { signal: exit.signal } : {}),
        });
        entry.stream.end();
      }
    });

    entry.attachTimer = setTimeout(() => {
      this.close(id);
    }, this.options.createTimeoutMs ?? DEFAULT_CREATE_TIMEOUT_MS);
    entry.attachTimer.unref();

    return { id, shell: session.shell, cwd: session.cwd };
  }

  /** 浏览器开始读取 SSE；同一会话只保留最新的一条流。 */
  stream(id: string, _req: IncomingMessage, res: ServerResponse): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    if (entry.attachTimer) {
      clearTimeout(entry.attachTimer);
      entry.attachTimer = undefined;
    }

    const previous = entry.stream;
    this.releaseBackpressure(entry);
    entry.stream = res;
    previous?.end();

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      // 让 Caddy/nginx 之类不要缓冲；Caddy 对 sse 站点本身也会关缓冲。
      "X-Accel-Buffering": "no",
      // SSE 是纯文本流，禁止被嗅探成脚本或嵌入 iframe。
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": CSP,
    });
    res.flushHeaders();
    res.socket?.setNoDelay(true);

    for (const chunk of entry.pending) writeFrame(res, { type: "data", data: chunk });
    entry.pending = [];
    entry.pendingChars = 0;
    this.applyBackpressure(entry);

    if (entry.exit) {
      writeFrame(res, {
        type: "exit",
        exitCode: entry.exit.exitCode,
        ...(entry.exit.signal !== undefined ? { signal: entry.exit.signal } : {}),
      });
      res.end();
      this.close(id);
      return true;
    }

    const keepAlive = setInterval(() => {
      if (!res.writableEnded) res.write(": keepalive\n\n");
    }, this.options.keepAliveMs ?? DEFAULT_KEEPALIVE_MS);
    keepAlive.unref();

    // 浏览器断开（含页面刷新、切走、网络中断）时结束 PTY。
    res.on("close", () => {
      clearInterval(keepAlive);
      if (entry.stream === res) this.close(id);
    });
    return true;
  }

  input(id: string, data: string): boolean {
    if (!data || data.length > MAX_INPUT_CHARS) return false;
    const entry = this.entries.get(id);
    if (!entry) return false;
    entry.session.write(data);
    return true;
  }

  resize(id: string, cols: unknown, rows: unknown): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    entry.session.resize(clampCols(cols), clampRows(rows));
    return true;
  }

  /** 结束一个终端；返回它是否存在。 */
  close(id: string, options: TerminalCloseOptions = {}): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    this.entries.delete(id);
    if (entry.attachTimer) clearTimeout(entry.attachTimer);
    this.releaseBackpressure(entry);
    const stream = entry.stream;
    entry.stream = undefined;
    if (stream && !stream.writableEnded) stream.end();
    entry.session.close(options);
    return true;
  }

  /**
   * 关闭工作目录在该目录内（含子目录）的所有命令行，并连同子进程一起结束。
   * 删除/归档会话前调用：浏览器只有断开才会回收 PTY，用户把命令行页留在
   * 别的标签页、或在里面跑着 dev server 时，Windows 会一直把 worktree
   * 当作 CWD 持有，递归删目录只会得到 EBUSY。返回关闭的数量。
   */
  closeUnder(dir: string): number {
    let closed = 0;
    for (const [id, entry] of [...this.entries]) {
      if (!pathWithin(entry.session.cwd, dir)) continue;
      if (this.close(id, { killTree: true })) closed += 1;
    }
    return closed;
  }

  /**
   * 关闭所有命令行。服务退出、关闭命令行功能时调用，必须连带结束 PTY
   * 启动的子进程：只杀 shell 的话，Windows 上残留的 dev server 会继续把
   * 工作目录当作 CWD 持有，下次启动清理会话时删目录仍然 EBUSY。
   */
  closeAll(): void {
    for (const id of [...this.entries.keys()]) this.close(id, { killTree: true });
  }

  private applyBackpressure(entry: Entry): void {
    const stream = entry.stream;
    if (!stream || entry.pausedOn || stream.writableEnded) return;
    if (stream.writableLength <= (this.options.highWaterBytes ?? DEFAULT_HIGH_WATER_BYTES)) return;
    entry.pausedOn = stream;
    entry.session.pause();
    stream.once("drain", this.drainHandler(entry, stream));
  }

  private drainHandler(entry: Entry, stream: ServerResponse): () => void {
    return () => {
      if (entry.pausedOn !== stream) return;
      entry.pausedOn = undefined;
      entry.session.resume();
    };
  }

  /** 换流或关闭时：暂停中的 PTY 恢复读取，旧流上等待的 drain 失效。 */
  private releaseBackpressure(entry: Entry): void {
    if (!entry.pausedOn) return;
    entry.pausedOn = undefined;
    entry.session.resume();
  }
}

function writeFrame(res: ServerResponse, message: TerminalServerMessage): void {
  if (res.writableEnded) return;
  res.write(`data: ${JSON.stringify(message)}\n\n`);
}
