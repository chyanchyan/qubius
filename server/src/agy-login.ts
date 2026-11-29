import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { defaultFindAgy, type AgyFinder } from "./agy.js";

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

interface LoginStream {
  on(event: "data", listener: (chunk: string) => void): void;
}

interface LoginStdin {
  write(chunk: string): void;
  end(): void;
}

export interface LoginProcess {
  stdout: LoginStream;
  stderr: LoginStream;
  stdin: LoginStdin;
  onClose(listener: (code: number | null) => void): void;
  /** spawn 失败等进程错误；缺省实现可以不提供。 */
  onError?(listener: (error: Error) => void): void;
  kill(): void;
}

export type LoginSpawn = (args: { argv: string[]; env: NodeJS.ProcessEnv }) => LoginProcess;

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
  outBaseline: number;
  errBaseline: number;
}

function defaultLoginSpawn(args: { argv: string[]; env: NodeJS.ProcessEnv }): LoginProcess {
  const child = spawn(args.argv[0]!, args.argv.slice(1), {
    env: { ...args.env, NO_COLOR: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  // 管道/ stdin 的错误不能变成未处理的 'error' 事件，否则会拖垮整个服务。
  child.stdin?.on("error", () => {});
  child.stdout?.on("error", () => {});
  child.stderr?.on("error", () => {});
  child.on("error", () => {});
  return {
    stdout: child.stdout as LoginStream,
    stderr: child.stderr as LoginStream,
    stdin: child.stdin as LoginStdin,
    onClose: (listener) => {
      child.on("close", listener);
    },
    onError: (listener) => {
      child.on("error", listener);
    },
    kill: () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // 进程可能已经退出。
      }
    },
  };
}

export class AgyLoginManager {
  private active = new Map<string, ActiveLogin>();

  constructor(private deps: AgyLoginDeps = {}) {}

  /** 起一次登录，返回 OAuth 授权 URL；拿到 URL 前进程退出则报错。 */
  start(): Promise<AgyLoginStartResult> {
    const findAgy = this.deps.findAgy ?? defaultFindAgy;
    const env = this.deps.env ?? process.env;
    const agy = findAgy(env);
    if (!agy) {
      return Promise.reject(new Error("找不到 agy（Antigravity CLI）。请先安装 Antigravity CLI。"));
    }
    const spawnFn = this.deps.spawn ?? defaultLoginSpawn;
    let proc: LoginProcess;
    try {
      proc = spawnFn({ argv: [agy, "acp", "--login"], env });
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

    return new Promise<AgyLoginStartResult>((resolve, reject) => {
      let startTimer: ReturnType<typeof setTimeout> | undefined;
      const clearStartTimer = () => {
        if (!startTimer) return;
        clearTimeout(startTimer);
        startTimer = undefined;
      };
      startTimer = setTimeout(() => {
        if (entry.status !== "waiting-url") return;
        entry.status = "done";
        clearStartTimer();
        try {
          proc.kill();
        } catch {
          // 进程可能已经退出。
        }
        reject(new Error("agy 登录启动超时：没有拿到授权 URL"));
      }, this.deps.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS);

      // 授权 URL 可能在 stdout 或 stderr（人读提示与错误输出走 stderr），两处都找。
      const maybeResolveUrl = () => {
        if (entry.status !== "waiting-url") return;
        const url = extractAgyLoginUrl(entry.stdout) ?? extractAgyLoginUrl(entry.stderr);
        if (!url) return;
        clearStartTimer();
        entry.status = "waiting-code";
        this.active.set(id, entry);
        entry.timer = setTimeout(() => {
          void this.cancel(id);
        }, this.deps.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS);
        entry.timer.unref?.();
        resolve({ id, url });
      };

      proc.stdout.on("data", (chunk) => {
        entry.stdout += chunk;
        maybeResolveUrl();
      });
      proc.stderr.on("data", (chunk) => {
        entry.stderr += chunk;
        maybeResolveUrl();
      });
      proc.onError?.((error) => {
        entry.stderr += `\n${error.message}`;
        if (entry.status === "waiting-url") {
          entry.status = "done";
          clearStartTimer();
          reject(new Error(`agy 登录进程启动失败：${error.message}`));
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
        clearStartTimer();
        entry.exitCode = code;
        if (entry.status === "waiting-url") {
          entry.status = "done";
          reject(new Error(`agy 登录进程提前退出：${entry.stderr.trim() || "未知错误"}`));
          return;
        }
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
    this.finish(entry, entry.exitCode, { ok: false, detail: "登录已取消" });
  }

  cancelAll(): void {
    for (const id of [...this.active.keys()]) {
      void this.cancel(id);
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

  private remove(entry: ActiveLogin): void {
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.completeTimer) clearTimeout(entry.completeTimer);
    if (this.active.get(entry.id) === entry) this.active.delete(entry.id);
  }
}
