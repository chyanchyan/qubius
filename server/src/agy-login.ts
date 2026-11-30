import { randomUUID } from "node:crypto";
import { defaultFindAgy, type AgyFinder } from "./agy.js";
import { childEnv } from "./child-env.js";
import {
  appendLoginOutput,
  defaultLoginSpawn,
  LOGIN_BUSY_MESSAGE,
  MAX_ACTIVE_LOGINS,
  MAX_LOGIN_OUTPUT,
  type LoginProcess,
  type LoginSpawn,
} from "./login-process.js";

export type { LoginProcess, LoginSpawn } from "./login-process.js";

/**
 * agy（Antigravity CLI）登录的编排。
 *
 * `agy acp --login` 是一个两步交互流程：先向 stdout 打印一个 Google OAuth 授权
 * URL，然后阻塞在 stdin 上等待用户把浏览器跳转回来的授权码（或完整 URL）贴进来，
 * 交换 token 后退出。这里把它拆成前后端两步，让登录在设置页里完成，而不是要求
 * 用户手工开终端。
 *
 * 进程执行（spawn）与二进制查找（findAgy）都可注入，单测不依赖真实登录。
 */

export function extractAgyLoginUrl(stdout: string): string | undefined {
  return stdout.match(/https:\/\/accounts\.google\.com\/[^\s"'`]+/)?.[0];
}

export interface AgyLoginStartResult {
  id: string;
  url: string;
}

export interface AgyLoginResult {
  ok: boolean;
  detail: string;
}

export interface AgyLoginDeps {
  findAgy?: AgyFinder;
  spawn?: LoginSpawn;
  env?: NodeJS.ProcessEnv;
  /** 从启动进程到拿到授权 URL 的时限；超时杀掉进程，避免请求一直挂着。 */
  startTimeoutMs?: number;
  /** 从拿到 URL 到完成登录的总时限；超时自动取消。 */
  timeoutMs?: number;
  /** 提交授权码后等待进程退出的时限；exchange 通常很快。 */
  completeTimeoutMs?: number;
}

const DEFAULT_START_TIMEOUT_MS = 30_000;
const DEFAULT_LOGIN_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_COMPLETE_TIMEOUT_MS = 60_000;

interface ActiveLogin {
  id: string;
  proc: LoginProcess;
  stdout: string;
  stderr: string;
  status: "waiting-url" | "waiting-code" | "completing" | "done";
  exitCode: number | null;
  timer?: ReturnType<typeof setTimeout>;
  completeTimer?: ReturnType<typeof setTimeout>;
  /** complete() 挂起的回调；cancel/退出时都要收口，避免前端一直等。 */
  onDone?: (result: AgyLoginResult) => void;
  /** 启动阶段（还没拿到 URL）的中止回调；拿到 URL 后清空。 */
  abortStart?: (detail: string) => void;
  outBaseline: number;
  errBaseline: number;
}

export class AgyLoginManager {
  private active = new Map<string, ActiveLogin>();

  constructor(private deps: AgyLoginDeps = {}) {}

  /** 起一次登录，返回 OAuth 授权 URL；拿到 URL 前进程退出则报错。 */
  start(): Promise<AgyLoginStartResult> {
    if (this.activeCount() >= MAX_ACTIVE_LOGINS) {
      return Promise.reject(new Error(LOGIN_BUSY_MESSAGE));
    }
    const findAgy = this.deps.findAgy ?? defaultFindAgy;
    const env = this.deps.env ?? process.env;
    const agy = findAgy(env);
    if (!agy) {
      return Promise.reject(new Error("找不到 agy（Antigravity CLI）。请先安装 Antigravity CLI。"));
    }
    const spawnFn = this.deps.spawn ?? defaultLoginSpawn;
    let proc: LoginProcess;
    try {
      // 登录进程不需要服务端令牌/密钥；只保留 PATH、HOME 等基础变量。
      proc = spawnFn({ argv: [agy, "acp", "--login"], env: childEnv(env) });
    } catch (error) {
      return Promise.reject(error);
    }
    const id = randomUUID();
    const entry: ActiveLogin = {
      id,
      proc,
      stdout: "",
      stderr: "",
      status: "waiting-url",
      exitCode: null,
      outBaseline: 0,
      errBaseline: 0,
    };
    // 启动阶段（尚未拿到授权 URL）也放进 active：服务关闭时 cancelAll 才能
    // 杀掉还在等待 URL 的进程，不能等 URL 出现才登记。
    this.active.set(id, entry);

    return new Promise<AgyLoginStartResult>((resolve, reject) => {
      let startTimer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      const clearStartTimer = () => {
        if (!startTimer) return;
        clearTimeout(startTimer);
        startTimer = undefined;
        entry.timer = undefined;
      };
      /** 启动失败/被取消时统一收口：拒绝 start()、清掉登记并杀掉进程。 */
      const failStart = (detail: string): void => {
        if (settled) return;
        settled = true;
        entry.status = "done";
        entry.abortStart = undefined;
        clearStartTimer();
        this.remove(entry);
        try {
          proc.kill();
        } catch {
          // 进程可能已经退出。
        }
        reject(new Error(detail));
      };
      // 服务关闭（cancelAll）时，start() 也要以明确错误落定，不能永远悬空。
      entry.abortStart = failStart;
      startTimer = setTimeout(() => {
        failStart("agy 登录启动超时：没有拿到授权 URL");
      }, this.deps.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS);
      // 启动计时器也挂在 entry 上，cancel/cancelAll/提前退出时统一清掉。
      entry.timer = startTimer;

      // 授权 URL 可能在 stdout 或 stderr（人读提示与错误输出走 stderr），两处都找。
      const maybeResolveUrl = () => {
        if (entry.status !== "waiting-url" || settled) return;
        const url = extractAgyLoginUrl(entry.stdout) ?? extractAgyLoginUrl(entry.stderr);
        if (!url) return;
        settled = true;
        entry.abortStart = undefined;
        clearStartTimer();
        entry.status = "waiting-code";
        entry.timer = setTimeout(() => {
          void this.cancel(id);
        }, this.deps.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS);
        entry.timer.unref?.();
        resolve({ id, url });
      };

      // stdout/stderr 只保留尾部上限；截断时同步夹紧 baseline，避免 complete()
      // 之后的 slice(outBaseline) 越界或丢掉关键的失败信息。
      const appendOutput = (stream: "stdout" | "stderr", chunk: string): void => {
        if (!chunk) return;
        if (stream === "stdout") {
          const dropped = Math.max(0, entry.stdout.length + chunk.length - MAX_LOGIN_OUTPUT);
          entry.stdout = appendLoginOutput(entry.stdout, chunk);
          if (dropped > 0) entry.outBaseline = Math.max(0, entry.outBaseline - dropped);
        } else {
          const dropped = Math.max(0, entry.stderr.length + chunk.length - MAX_LOGIN_OUTPUT);
          entry.stderr = appendLoginOutput(entry.stderr, chunk);
          if (dropped > 0) entry.errBaseline = Math.max(0, entry.errBaseline - dropped);
        }
      };

      proc.stdout.on("data", (chunk) => {
        appendOutput("stdout", chunk);
        maybeResolveUrl();
      });
      proc.stderr.on("data", (chunk) => {
        appendOutput("stderr", chunk);
        maybeResolveUrl();
      });
      proc.onError?.((error) => {
        appendOutput("stderr", `\n${error.message}`);
        if (entry.status === "waiting-url") {
          failStart(`agy 登录进程启动失败：${error.message}`);
          return;
        }
        if (entry.status !== "done") {
          this.finish(entry, entry.exitCode, {
            ok: false,
            detail: `agy 登录进程失败：${error.message}`.slice(-500),
          });
        }
      });
      proc.onClose((code) => {
        entry.exitCode = code;
        if (entry.status === "waiting-url") {
          failStart(`agy 登录进程提前退出：${entry.stderr.trim() || "未知错误"}`);
          return;
        }
        clearStartTimer();
        if (entry.status === "completing") {
          this.finish(entry, code);
        } else {
          // 还没提交授权码就退出：清掉，后续 complete 会报「已过期」。
          this.remove(entry);
        }
      });
    });
  }

  /** 提交授权码（或完整跳转 URL），等待 agy 交换 token 并退出。 */
  complete(id: string, code: string): Promise<AgyLoginResult> {
    const entry = this.active.get(id);
    if (!entry) return Promise.resolve({ ok: false, detail: "登录会话不存在或已过期，请重新开始" });
    const input = code.trim();
    if (!input) return Promise.resolve({ ok: false, detail: "请粘贴授权码或完整跳转 URL" });
    if (entry.status !== "waiting-code") {
      return Promise.resolve({ ok: false, detail: "登录已经提交或结束" });
    }
    entry.status = "completing";
    entry.outBaseline = entry.stdout.length;
    entry.errBaseline = entry.stderr.length;
    return new Promise<AgyLoginResult>((resolve) => {
      entry.onDone = resolve;
      try {
        entry.proc.stdin.write(`${input}\n`);
        entry.proc.stdin.end();
      } catch (error) {
        this.finish(entry, entry.exitCode, {
          ok: false,
          detail: `提交授权码失败：${error instanceof Error ? error.message : String(error)}`.slice(-500),
        });
        return;
      }
      entry.completeTimer = setTimeout(() => {
        this.finish(entry, entry.exitCode, { ok: false, detail: "agy 登录超时，请重试" });
      }, this.deps.completeTimeoutMs ?? DEFAULT_COMPLETE_TIMEOUT_MS);
      entry.completeTimer.unref?.();
    });
  }

  async cancel(id: string): Promise<void> {
    const entry = this.active.get(id);
    if (!entry) return;
    // 启动阶段（还没拿到 URL）：abortStart 会拒绝 start() 并清理登记。
    if (entry.abortStart) {
      entry.abortStart("登录已取消");
      return;
    }
    this.finish(entry, entry.exitCode, { ok: false, detail: "登录已取消" });
  }

  cancelAll(): void {
    for (const entry of [...this.active.values()]) {
      // 启动阶段的会话必须让 start() 以明确错误落定，不能只杀进程留悬空 Promise。
      if (entry.abortStart) {
        entry.abortStart("服务正在关闭，登录已取消");
        continue;
      }
      void this.cancel(entry.id);
    }
  }

  private finish(entry: ActiveLogin, code: number | null, override?: AgyLoginResult): void {
    if (entry.status === "done") return;
    const result = override ?? (code === 0
      ? { ok: true, detail: entry.stdout.slice(entry.outBaseline).trim() || "登录成功" }
      : {
        ok: false,
        detail: (entry.stderr.slice(entry.errBaseline).trim()
          || entry.stdout.slice(entry.outBaseline).trim()
          || "登录失败").slice(-500),
      });
    entry.status = "done";
    const done = entry.onDone;
    entry.onDone = undefined;
    this.remove(entry);
    try {
      entry.proc.kill();
    } catch {
      // 进程可能已经退出。
    }
    done?.(result);
  }

  /** 进行中的登录数；done 的条目会被移除，这里再兜一层。 */
  private activeCount(): number {
    let count = 0;
    for (const entry of this.active.values()) {
      if (entry.status !== "done") count += 1;
    }
    return count;
  }

  private remove(entry: ActiveLogin): void {
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.completeTimer) clearTimeout(entry.completeTimer);
    if (this.active.get(entry.id) === entry) this.active.delete(entry.id);
  }
}
