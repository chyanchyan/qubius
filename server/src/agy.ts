import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TokenUsage } from "./types.js";

/**
 * Antigravity CLI（agy）无头调用的共享实现。
 *
 * prl-role 的只读角色和多模型讨论都只需要一次纯文本模型调用，这里把
 * 「找二进制 → 拼 argv → 写 stdin → 解析 NDJSON → 映射用量 → 错误归类」
 * 抽成一套，避免在 role-agent 和 discussion 里复制两份。进程执行（runner）
 * 与二进制查找（findAgy）都可注入，单测不依赖真实 agy 或登录状态。
 *
 * 官方无头调用：`agy --input-format stream-json --output-format stream-json
 * [--model <id>]`，stdin 一行 `{"event":"user","message":{"content":"..."}}`，
 * stdout 是 NDJSON（init / step_update / result）。
 */

export interface AgyRunInput {
  argv: string[];
  stdin: string;
  timeoutMs: number;
  signal: AbortSignal;
  env: NodeJS.ProcessEnv;
}

export interface AgyRunResult {
  stdout: string;
  stderr: string;
  /** 正常退出码；被超时/中止/信号杀死时没有正常退出码，为 null。 */
  exitCode: number | null;
  /** 因为超时被强制结束。 */
  timedOut: boolean;
  /** 因为请求中止被强制结束。 */
  aborted: boolean;
}

export type AgyRunner = (input: AgyRunInput) => Promise<AgyRunResult>;

export type AgyFinder = (env: NodeJS.ProcessEnv) => string | undefined;

export interface AgyTextDeps {
  runner?: AgyRunner;
  findAgy?: AgyFinder;
  env?: NodeJS.ProcessEnv;
}

export interface AgyTextInput {
  model: string;
  systemPrompt: string;
  prompt: string;
  timeoutMs: number;
  signal: AbortSignal;
}

export interface AgyTextResult {
  text: string;
  usage?: TokenUsage;
}

/** 判断文件是否存在且可执行。 */
function isExecutableFile(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * 查找 agy 二进制：AGY_BIN 环境变量 → PATH → ~/.local/bin/agy。
 * 与原型脚本 /home/q/.claude/scripts/agy-ask 的查找顺序一致。
 */
export function defaultFindAgy(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const fromEnv = env.AGY_BIN?.trim();
  if (fromEnv) return fromEnv;
  const pathEnv = env.PATH ?? "";
  const exts = process.platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, `agy${ext}`);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  for (const ext of exts) {
    const local = path.join(os.homedir(), ".local", "bin", `agy${ext}`);
    if (isExecutableFile(local)) return local;
  }
  return undefined;
}

/**
 * 用 child_process.spawn 起一次 agy。cwd 固定指向新建的空临时目录，
 * 避免 agy 读写调用方的工作区；进程放到独立进程组，超时或中止时整组杀掉。
 */
export function defaultAgyRunner(input: AgyRunInput): Promise<AgyRunResult> {
  return new Promise((resolve, reject) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "qubius-agy-"));
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(input.argv[0]!, input.argv.slice(1), {
        cwd,
        env: { ...input.env, NO_COLOR: "1" },
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (error) {
      fs.rmSync(cwd, { recursive: true, force: true });
      reject(error);
      return;
    }
    // 按 UTF-8 解码，避免多字节中文在管道分块边界被拆坏。
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const killGroup = () => {
      try {
        if (child.pid !== undefined) {
          if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        }
      } catch {
        // 进程可能已经退出；清理失败不影响结果。
      }
    };

    const onAbort = () => {
      aborted = true;
      killGroup();
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      input.signal.removeEventListener("abort", onAbort);
      try {
        fs.rmSync(cwd, { recursive: true, force: true });
      } catch {
        // 临时目录清理失败不能吞掉结果，否则调用方会一直等。
      }
      resolve({ stdout, stderr, exitCode: child.exitCode, timedOut, aborted });
    };

    timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, input.timeoutMs);
    input.signal.addEventListener("abort", onAbort, { once: true });
    if (input.signal.aborted) onAbort();

    child.stdout?.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      // spawn 本身失败（例如权限问题）没有 stderr，记到 stderr 供错误提示。
      stderr += `\n${error.message}`;
      finish();
    });
    child.on("close", () => {
      finish();
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(input.stdin);
  });
}

/** result 事件里用到的字段；字段缺省时按 undefined 处理。 */
export interface AgyResultEnvelope {
  status?: unknown;
  response?: unknown;
  error?: unknown;
  usage?: unknown;
  denied_actions?: unknown;
}

/**
 * 解析 agy 的 NDJSON 输出：忽略非 JSON 行，累计 step_update.text_delta，
 * 以最后一个 result 为准。
 */
export function parseAgyStream(stdout: string): {
  result: AgyResultEnvelope | undefined;
  accumulated: string;
} {
  let result: AgyResultEnvelope | undefined;
  let accumulated = "";
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;
    const record = obj as Record<string, unknown>;
    if (record.event === "step_update") {
      const step = record.step_update && typeof record.step_update === "object"
        ? record.step_update as Record<string, unknown>
        : {};
      // 只收 agent_response 的文本增量，避免把工具输出/其它 step 混进兜底答案。
      if (step.step_type !== "agent_response") continue;
      const delta = step.text_delta;
      if (typeof delta === "string" && delta) accumulated += delta;
    } else if (record.event === "result") {
      result = record.result && typeof record.result === "object"
        ? record.result as AgyResultEnvelope
        : {};
    }
  }
  return { result, accumulated };
}

/** 把 agy 的 usage（snake_case、字段可能缺省）映射成 TokenUsage。 */
export function mapAgyUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const num = (value: unknown): number => (
    typeof value === "number" && Number.isFinite(value) ? value : 0
  );
  return {
    input: num(record.input_tokens),
    output: num(record.output_tokens),
    cacheRead: num(record.cache_read_tokens),
    cacheWrite: 0,
  };
}

/** 未登录（authentication failed or timed out）之类提示的粗判。 */
function isAuthText(text: string): boolean {
  return /auth|login|credential|signed in|sign in/i.test(text);
}

function authNote(text: string): string {
  return isAuthText(text) ? "（未登录：请在设置页「Antigravity（agy）登录」里登录）" : "";
}

/** 没有 result 事件时的错误；stderr 带 auth 时归为未登录。 */
function noResultMessage(stderrTail: string): string {
  const tail = stderrTail ? stderrTail.slice(-500) : "";
  if (isAuthText(stderrTail)) {
    return `agy 未登录：请在设置页「Antigravity（agy）登录」里登录${tail ? `（${tail}）` : ""}`;
  }
  return `agy 没有返回结果${tail ? `：${tail}` : ""}`;
}

/** status 非 SUCCESS 时的错误，附带 result.error 和 stderr 尾部。 */
function statusMessage(err: string, stderrTail: string): string {
  const note = authNote(`${err}\n${stderrTail}`);
  const extra = stderrTail && !stderrTail.includes(err) ? `（${stderrTail.slice(-300)}）` : "";
  return `agy 调用失败：${err}${note}${extra}`;
}

/**
 * 执行一次 agy 纯文本调用：拼 system prompt 与用户 prompt、写 stdin、解析结果。
 * 抛出的错误都带可定位的中文提示（缺失、未登录、超时、非 SUCCESS、空回答）。
 */
export async function callAgyText(deps: AgyTextDeps, input: AgyTextInput): Promise<AgyTextResult> {
  const runner = deps.runner ?? defaultAgyRunner;
  const findAgy = deps.findAgy ?? defaultFindAgy;
  const env = deps.env ?? process.env;
  if (input.signal.aborted) throw new Error("已停止");
  const agy = findAgy(env);
  if (!agy) {
    throw new Error("找不到 agy（Antigravity CLI）。请先安装 Antigravity CLI。");
  }
  const combined = input.systemPrompt.trim()
    ? `${input.systemPrompt}\n\n${input.prompt}`
    : input.prompt;
  const payload = `${JSON.stringify({ event: "user", message: { content: combined } })}\n`;
  const run = await runner({
    argv: [
      agy,
      // 只读调用：plan 模式不落盘，禁用 slash/skill 展开，避免把仓库文本里的
      // 指令当成用户命令执行；进程本身也跑在空临时目录里。
      "--mode", "plan",
      "--disable-slash-commands",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--model", input.model,
    ],
    stdin: payload,
    timeoutMs: input.timeoutMs,
    signal: input.signal,
    env,
  });
  if (run.timedOut) throw new Error("agy 调用超时");
  if (run.aborted) throw new Error("已停止");
  const { result, accumulated } = parseAgyStream(run.stdout);
  const stderrTail = run.stderr.trim();
  if (!result) throw new Error(noResultMessage(stderrTail));
  const status = typeof result.status === "string" ? result.status : "";
  if (status !== "SUCCESS") {
    const err = typeof result.error === "string" && result.error.trim()
      ? result.error.trim()
      : `status=${status || "UNKNOWN"}`;
    throw new Error(statusMessage(err, stderrTail));
  }
  const text = typeof result.response === "string" && result.response.trim()
    ? result.response.trim()
    : accumulated.trim();
  if (!text) {
    const denied = Array.isArray(result.denied_actions)
      ? [...new Set(result.denied_actions.filter((item): item is string => typeof item === "string"))]
      : [];
    throw new Error(denied.length
      ? `agy 没有返回内容（被拒绝的操作：${denied.join("、").slice(0, 300)}）`
      : "agy 没有返回内容");
  }
  const usage = mapAgyUsage(result.usage);
  return { text, ...(usage ? { usage } : {}) };
}
