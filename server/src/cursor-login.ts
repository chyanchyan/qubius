import { randomUUID } from "node:crypto";
import { childEnv } from "./child-env.js";
import { defaultFindCursor, type CursorFinder } from "./cursor.js";
import {
  appendLoginOutput,
  defaultLoginSpawn,
  LOGIN_BUSY_MESSAGE,
  MAX_ACTIVE_LOGINS,
  type LoginProcess,
  type LoginSpawn,
} from "./login-process.js";

/**
 * Cursor CLI 登录的编排。
 *
 * `cursor-agent login` 是浏览器授权流程：进程打开浏览器（无头环境用
 * `NO_OPEN_BROWSER=1` 改成打印 URL），然后轮询 Cursor 的授权状态，用户在
 * 浏览器里完成后进程自己以 0 退出，不需要回贴授权码。这里把它拆成
 * 「启动并拿到 URL」和「前端轮询结果」两步，让登录在设置页里完成。
 *
 * 登录凭据由 Cursor CLI 自己写到用户级凭据文件（Linux 上是
 * `$XDG_CONFIG_HOME/cursor/auth.json`，macOS 在钥匙串），不在
 * `CURSOR_CONFIG_DIR` 里；因此普通调用继续使用隔离的配置目录也不会挡住登录。
 *
 * 进程执行（spawn）与二进制查找（findCursor）都可注入，单测不依赖真实登录。
 */

export function extractCursorLoginUrl(stdout: string): string | undefined {
  // 排除空白、引号和终端控制字符（ANSI 颜色码可能紧贴在 URL 后面）。
  // 只接受登录深链：启动时的更新提示（如 /changelog）等普通 cursor.com 链接
  // 不能当成授权页，否则分块到达时会先命中错误链接并提前收口。
  const match = stdout.match(
    /https:\/\/(?:[a-z0-9-]+\.)*cursor\.com\/loginDeepControl\?[^\s"'`<>\x00-\x1f]+/i,
  )?.[0];
  return match?.replace(/[.,;!?)]+$/, "");
}

export interface CursorLoginStartResult {
  id: string;
  url: string;
}

export type CursorLoginState = "pending" | "success" | "error" | "cancelled" | "expired";

export interface CursorLoginStatus {
  status: CursorLoginState;
  detail?: string;
}

export interface CursorLoginDeps {
  findCursor?: CursorFinder;
  spawn?: LoginSpawn;
  env?: NodeJS.ProcessEnv;
  /** 从启动进程到拿到授权 URL 的时限；超时杀掉进程，避免请求一直挂着。 */
  startTimeoutMs?: number;
  /** 从拿到 URL 到浏览器完成登录的总时限；超时自动取消。 */
  timeoutMs?: number;
  /** 登录结束后结果保留多久，供前端轮询取走；超时后返回「已过期」。 */
  resultTtlMs?: number;
}

const DEFAULT_START_TIMEOUT_MS = 30_000;
const DEFAULT_LOGIN_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_RESULT_TTL_MS = 5 * 60_000;

/**
 * 已完成但仍保留结果（供前端轮询）的登录条数上限。单个条目最多
 * stdout+stderr 各 64 KiB，限制 20 条把窗口内的内存占用压在 ~2.5 MiB；
 * 超出时淘汰最旧的条目，避免高频 start→失败把结果窗口撑爆。
 */
export const MAX_RETAINED_LOGINS = 20;

interface ActiveLogin {
  id: string;
  proc: LoginProcess;
  stdout: string;
  stderr: string;
  status: CursorLoginState;
  detail?: string;
  timer?: ReturnType<typeof setTimeout>;
  resultTimer?: ReturnType<typeof setTimeout>;
  /** 启动阶段（还没拿到 URL）的中止回调；拿到 URL 后清空。 */
  abortStart?: (detail: string) => void;
}

function tail(text: string): string {
  return text.trim().slice(-500);
}

export class CursorLoginManager {
  private active = new Map<string, ActiveLogin>();

  constructor(private deps: CursorLoginDeps = {}) {}

  /** 起一次登录，返回需要在浏览器里打开的授权 URL；拿到 URL 前进程退出则报错。 */
  start(): Promise<CursorLoginStartResult> {
    if (this.pendingCount() >= MAX_ACTIVE_LOGINS) {
      return Promise.reject(new Error(LOGIN_BUSY_MESSAGE));
    }
    const findCursor = this.deps.findCursor ?? defaultFindCursor;
    const env = this.deps.env ?? process.env;
    const cursor = findCursor(env);
    if (!cursor) {
      return Promise.reject(new Error("找不到 cursor-agent（Cursor CLI）。请先安装 Cursor CLI。"));
    }
    const spawnFn = this.deps.spawn ?? defaultLoginSpawn;
    let proc: LoginProcess;
    try {
      proc = spawnFn({ argv: [cursor, "login"], env: this.loginEnv(env) });
    } catch (error) {
      return Promise.reject(error);
    }
    const id = randomUUID();
    const entry: ActiveLogin = {
      id,
      proc,
      stdout: "",
      stderr: "",
      status: "pending",
    };
    // 启动阶段（尚未拿到 URL）也放进 active：服务关闭时 cancelAll 才能杀掉
    // 还没输出授权链接的进程。
    this.active.set(id, entry);

    return new Promise<CursorLoginStartResult>((resolve, reject) => {
      let startTimer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      const clearStartTimer = () => {
        if (!startTimer) return;
        clearTimeout(startTimer);
        startTimer = undefined;
      };
      const fail = (detail: string) => {
        if (settled) return;
        settled = true;
        clearStartTimer();
        entry.status = "error";
        entry.detail = detail;
        this.kill(entry);
        this.retain(entry);
        reject(new Error(detail));
      };
      entry.abortStart = (detail: string) => {
        if (settled) return;
        settled = true;
        clearStartTimer();
        this.kill(entry);
        reject(new Error(detail));
      };

      startTimer = setTimeout(() => {
        fail("cursor-agent 登录启动超时：没有拿到授权 URL");
      }, this.deps.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS);

      // 授权 URL 可能在 stdout 或 stderr，两处都找。
      const maybeResolveUrl = () => {
        if (settled) return;
        const url = extractCursorLoginUrl(entry.stdout) ?? extractCursorLoginUrl(entry.stderr);
        if (!url) return;
        settled = true;
        entry.abortStart = undefined;
        clearStartTimer();
        entry.timer = setTimeout(() => {
          this.fail(entry, "登录超时，请重试");
        }, this.deps.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS);
        entry.timer.unref?.();
        resolve({ id, url });
      };

      proc.stdout.on("data", (chunk) => {
        entry.stdout = appendLoginOutput(entry.stdout, chunk);
        maybeResolveUrl();
      });
      proc.stderr.on("data", (chunk) => {
        entry.stderr = appendLoginOutput(entry.stderr, chunk);
        maybeResolveUrl();
      });
      proc.onError?.((error) => {
        entry.stderr = appendLoginOutput(entry.stderr, `\n${error.message}`);
        if (!settled) {
          fail(`cursor-agent 登录进程启动失败：${error.message}`);
          return;
        }
        if (entry.status === "pending") {
          this.fail(entry, `cursor-agent 登录进程失败：${error.message}`);
        }
      });
      proc.onClose((code) => {
        clearStartTimer();
        if (!settled) {
          fail(`cursor-agent 登录进程提前退出：${tail(entry.stderr) || tail(entry.stdout) || "未知错误"}`);
          return;
        }
        if (entry.status !== "pending") return;
        if (code === 0) {
          this.finish(entry, { status: "success", detail: "登录成功" });
        } else {
          this.finish(entry, {
            status: "error",
            detail: tail(entry.stderr) || tail(entry.stdout) || "登录失败",
          });
        }
      });
    });
  }

  /** 查询一次登录进度；未知或已清理的 id 返回 expired。 */
  status(id: string): CursorLoginStatus {
    const entry = this.active.get(id);
    if (!entry) {
      return { status: "expired", detail: "登录会话不存在或已过期，请重新开始" };
    }
    return entry.detail
      ? { status: entry.status, detail: entry.detail }
      : { status: entry.status };
  }

  async cancel(id: string): Promise<void> {
    const entry = this.active.get(id);
    if (!entry) return;
    if (entry.status === "pending") {
      this.finish(entry, { status: "cancelled", detail: "登录已取消" });
      return;
    }
    this.remove(entry);
  }

  cancelAll(): void {
    for (const entry of [...this.active.values()]) {
      if (entry.abortStart) {
        entry.abortStart("服务正在关闭，登录已取消");
      } else if (entry.status === "pending") {
        this.finish(entry, { status: "cancelled", detail: "服务正在关闭，登录已取消" });
      }
      this.kill(entry);
      this.remove(entry);
    }
  }

  private loginEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    // 登录进程不继承服务端令牌/密钥；NO_OPEN_BROWSER 是这里显式加的行为开关。
    const next: NodeJS.ProcessEnv = { ...childEnv(env), NO_OPEN_BROWSER: "1" };
    // 登录凭据要写到 Cursor CLI 的默认位置，普通调用才能读到；不跟随调用侧的
    // 隔离配置目录（那里只有权限设置）。
    delete next.CURSOR_CONFIG_DIR;
    return next;
  }

  /** 进行中的登录数；结果保留期的 success/error/cancelled 条目不计入。 */
  private pendingCount(): number {
    let count = 0;
    for (const entry of this.active.values()) {
      if (entry.status === "pending") count += 1;
    }
    return count;
  }

  private fail(entry: ActiveLogin, detail: string): void {
    if (entry.status !== "pending") return;
    this.finish(entry, { status: "error", detail });
  }

  private finish(entry: ActiveLogin, result: CursorLoginStatus): void {
    if (entry.status !== "pending") return;
    entry.status = result.status;
    entry.detail = result.detail;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    this.kill(entry);
    this.retain(entry);
  }

  /** 结束后保留一小段时间，让前端的下一次轮询能拿到结果。 */
  private retain(entry: ActiveLogin): void {
    if (entry.resultTimer) clearTimeout(entry.resultTimer);
    entry.resultTimer = setTimeout(() => {
      this.remove(entry);
    }, this.deps.resultTtlMs ?? DEFAULT_RESULT_TTL_MS);
    entry.resultTimer.unref?.();
    this.evictRetained();
  }

  /**
   * 已完成条目按插入顺序保留最近的 MAX_RETAINED_LOGINS 条。
   * pending 的进行中登录不计入，也不会被淘汰。
   */
  private evictRetained(): void {
    const retained: ActiveLogin[] = [];
    for (const entry of this.active.values()) {
      if (entry.status !== "pending") retained.push(entry);
    }
    let excess = retained.length - MAX_RETAINED_LOGINS;
    // Map 保持插入顺序，从最旧的开始淘汰；最新保留的一条在末尾。
    for (const entry of retained) {
      if (excess <= 0) break;
      this.remove(entry);
      excess -= 1;
    }
  }

  private remove(entry: ActiveLogin): void {
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.resultTimer) clearTimeout(entry.resultTimer);
    if (this.active.get(entry.id) === entry) this.active.delete(entry.id);
  }

  private kill(entry: ActiveLogin): void {
    try {
      entry.proc.kill();
    } catch {
      // 进程可能已经退出。
    }
  }
}
