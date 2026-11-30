import { spawn } from "node:child_process";

/**
 * agy / cursor 登录共用的子进程封装。
 *
 * 登录进程的 stdout/stderr 用来提取授权 URL 和失败原因，stdin 供 agy 这类
 * 需要回贴授权码的流程写入。把类型和真实实现放在一起，两个登录编排器都
 * 可以在单测里注入假进程。
 */

export interface LoginStream {
  on(event: "data", listener: (chunk: string) => void): void;
}

export interface LoginStdin {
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

/** 同时最多几个进行中的登录；超出的请求直接拒绝，避免进程和缓冲失控。 */
export const MAX_ACTIVE_LOGINS = 3;
/** 达到并发上限时的统一文案。 */
export const LOGIN_BUSY_MESSAGE = "同时进行的登录过多，请稍后再试";

/** 单个登录进程 stdout/stderr 的累积上限；超出只保留尾部。 */
export const MAX_LOGIN_OUTPUT = 64 * 1024;

/** 追加登录输出并限制总长度；返回只保留尾部上限的新字符串。 */
export function appendLoginOutput(
  current: string,
  chunk: string,
  max = MAX_LOGIN_OUTPUT,
): string {
  if (!chunk) return current;
  const next = current + chunk;
  return next.length > max ? next.slice(next.length - max) : next;
}

export function defaultLoginSpawn(args: { argv: string[]; env: NodeJS.ProcessEnv }): LoginProcess {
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
