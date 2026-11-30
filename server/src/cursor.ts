import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { childEnv } from "./child-env.js";
import type { TokenUsage } from "./types.js";

/**
 * Cursor CLI（cursor-agent）的只读文本调用。
 *
 * 普通执行模型（在会话工作区里读写文件、跑命令）走 cursor-agent.ts 的
 * runCursorAgentTurn；本文件只负责规划、只读角色、讨论发言和标题总结这类
 * 不需要工作区的调用。Cursor 没有像 agy 那样的“全量禁用工具”开关，所以
 * 这里用三层限制把它压成纯文本问答：
 * 1. 每次调用都在空临时目录里，并写一个隔离的 CURSOR_CONFIG_DIR：
 *    permissions.deny 拒绝读/写/命令/网络/MCP，approvalMode=allowlist 且
 *    允许列表为空；print 模式遇到需要授权的操作会直接拒绝。
 * 2. `--mode ask` 只做问答/只读行为，不进入 agent 模式。
 * 3. 进程放在独立进程组里，超时/中止整组杀掉。
 *
 * 认证用 CURSOR_API_KEY（优先用配置里的 API key，否则继承服务环境变量），
 * 也可以不填 key，在设置页完成 `cursor-agent login` 的浏览器登录。登录凭据
 * 由 Cursor CLI 写到用户级凭据文件（Linux 是 `$XDG_CONFIG_HOME/cursor/auth.json`，
 * macOS 在钥匙串），不在 CURSOR_CONFIG_DIR 里，所以隔离配置目录不影响读取登录。
 *
 * 官方无头调用：`cursor-agent -p <prompt> --mode ask --output-format
 * stream-json --trust --model <id>`，stdout 是 NDJSON，最后一条 result
 * 事件带最终回答。
 */

export interface CursorRunInput {
  argv: string[];
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal: AbortSignal;
}

export interface CursorRunResult {
  stdout: string;
  stderr: string;
  /** 正常退出码；被超时/中止/信号杀死时没有正常退出码，为 null。 */
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
}

export type CursorRunner = (input: CursorRunInput) => Promise<CursorRunResult>;

export type CursorFinder = (env: NodeJS.ProcessEnv) => string | undefined;

export interface CursorTextDeps {
  runner?: CursorRunner;
  findCursor?: CursorFinder;
  env?: NodeJS.ProcessEnv;
}

export interface CursorTextInput {
  model: string;
  systemPrompt: string;
  prompt: string;
  timeoutMs: number;
  signal: AbortSignal;
  /** 可选的 Cursor API key；空串表示继承服务进程的 CURSOR_API_KEY。 */
  apiKey?: string;
}

export interface CursorTextResult {
  text: string;
  usage?: TokenUsage;
}

/** Cursor CLI 的隔离配置：拒绝全部工具命名空间，且没有任何允许项。 */
export const CURSOR_TEXT_ONLY_CONFIG = {
  version: 1,
  permissions: {
    allow: [] as string[],
    deny: [
      "Read(**)",
      "Write(**)",
      "Shell(*)",
      "WebFetch(*)",
      "Mcp(*:*)",
    ],
  },
  approvalMode: "allowlist",
};

/** 判断文件是否存在且可执行。 */
function isExecutableFile(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function executableNames(env: NodeJS.ProcessEnv): string[] {
  const exts = process.platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  const names: string[] = [];
  for (const base of ["cursor-agent", "agent"]) {
    for (const ext of exts) names.push(`${base}${ext}`);
  }
  return names;
}

/**
 * 查找 Cursor CLI：CURSOR_BIN 环境变量 → PATH 里的 cursor-agent / agent →
 * ~/.local/bin 下的同名文件。
 */
export function defaultFindCursor(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const fromEnv = env.CURSOR_BIN?.trim();
  if (fromEnv) return fromEnv;
  const pathEnv = env.PATH ?? "";
  const names = executableNames(env);
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  for (const name of names) {
    const local = path.join(os.homedir(), ".local", "bin", name);
    if (isExecutableFile(local)) return local;
  }
  return undefined;
}

/** 写隔离的 Cursor 配置目录；每次调用一个临时目录。 */
export function prepareCursorTextOnlyConfig(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "cli-config.json"),
    `${JSON.stringify(CURSOR_TEXT_ONLY_CONFIG, null, 2)}\n`,
    "utf8",
  );
}

/**
 * 用 child_process.spawn 起一次 cursor-agent。临时工作区和隔离配置目录都在
 * 同一个临时目录里，结束后一起删除；进程放到独立进程组，超时或中止时整组杀掉。
 */
export function defaultCursorRunner(input: CursorRunInput): Promise<CursorRunResult> {
  return new Promise((resolve, reject) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "qubius-cursor-"));
    const configDir = path.join(cwd, ".cursor-config");
    try {
      prepareCursorTextOnlyConfig(configDir);
    } catch (error) {
      fs.rmSync(cwd, { recursive: true, force: true });
      reject(error);
      return;
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(input.argv[0]!, input.argv.slice(1), {
        cwd,
        env: {
          ...input.env,
          NO_COLOR: "1",
          CURSOR_CONFIG_DIR: configDir,
        },
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (error) {
      fs.rmSync(cwd, { recursive: true, force: true });
      reject(error);
      return;
    }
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
        // 临时目录清理失败不能吞掉结果。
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
      stderr += `\n${error.message}`;
      finish();
    });
    child.on("close", () => {
      finish();
    });
  });
}

/** result 事件里可能出现的字段。 */
export interface CursorResultEnvelope {
  status?: unknown;
  result?: unknown;
  response?: unknown;
  text?: unknown;
  error?: unknown;
  is_error?: unknown;
  usage?: unknown;
}

/**
 * 解析 cursor-agent 的 stream-json：兼容 Claude Code 风格的 assistant /
 * result 事件，也兼容 Cursor 自己的 text 事件；非 JSON 行直接忽略。
 */
export function parseCursorStream(stdout: string): {
  result: CursorResultEnvelope | undefined;
  accumulated: string;
  error: string | undefined;
} {
  let result: CursorResultEnvelope | undefined;
  let accumulated = "";
  let error: string | undefined;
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
    if (record.type === "result") {
      result = record;
      const message = record.error;
      if (typeof message === "string" && message.trim()) error = message.trim();
      continue;
    }
    if (record.type === "error") {
      const message = record.message ?? record.error;
      if (typeof message === "string" && message.trim()) error = message.trim();
      continue;
    }
    if (record.type === "assistant" && record.message && typeof record.message === "object") {
      const message = record.message as Record<string, unknown>;
      const content = Array.isArray(message.content) ? message.content : [];
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const item = block as Record<string, unknown>;
        if (item.type === "text" && typeof item.text === "string" && item.text) {
          accumulated += item.text;
        }
      }
      continue;
    }
    if (record.type === "stream_event" && record.event && typeof record.event === "object") {
      const event = record.event as Record<string, unknown>;
      if (event.type === "content_block_delta" && event.delta && typeof event.delta === "object") {
        const delta = event.delta as Record<string, unknown>;
        if (typeof delta.text === "string" && delta.text) accumulated += delta.text;
      }
      continue;
    }
    if (record.type === "text" && typeof record.text === "string" && record.text) {
      accumulated += record.text;
    }
  }
  return { result, accumulated, error };
}

/** 把 Cursor 的 usage（字段可能缺省）映射成 TokenUsage。 */
export function mapCursorUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const num = (value: unknown): number => (
    typeof value === "number" && Number.isFinite(value) ? value : 0
  );
  return {
    input: num(record.input_tokens ?? record.inputTokens),
    output: num(record.output_tokens ?? record.outputTokens),
    cacheRead: num(record.cache_read_tokens ?? record.cacheReadTokens),
    cacheWrite: num(record.cache_creation_tokens ?? record.cacheWriteTokens),
  };
}

/** 未登录/API key 无效的粗判。 */
function isAuthText(text: string): boolean {
  return /auth|login|api[ _-]?key|unauthorized|not logged in|invalid key|401/i.test(text);
}

const LOGIN_HINT = "请在设置页的「本机 CLI 登录」里登录 Cursor，或给 Cursor 接口填 API key / 设置 CURSOR_API_KEY";

function authNote(text: string): string {
  return isAuthText(text) ? `（未登录或 API key 无效：${LOGIN_HINT}）` : "";
}

const PROMPT_ELISION_MARKER = "\n\n…（内容过长，中间部分已省略）…\n\n";

/** UTF-8 续字节（10xxxxxx）。 */
function isUtf8ContinuationByte(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

/** UTF-16 高代理（0xD800-0xDBFF），代理对的前半个。 */
function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/** UTF-16 低代理（0xDC00-0xDFFF），代理对的后半个。 */
function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * 按预算截断提示词：保留头 60%、尾 35%，中间插入省略标记。
 *
 * mode 为 "bytes" 时按 UTF-8 字节预算（Unix argv），"units" 时按 UTF-16
 * code unit 预算（Windows 命令行）。两种模式的切点都会回退/前移到字符起始：
 * 字节模式跳过续字节（10xxxxxx），unit 模式跳过被截断的代理对，避免输出
 * U+FFFD 或孤立代理。只在字符边界取舍，因此结果可能略少于预算。
 */
export function clipPromptFor(text: string, maxUnits: number, mode: "bytes" | "units"): string {
  if (mode === "bytes") {
    if (Buffer.byteLength(text, "utf8") <= maxUnits) return text;
    const buffer = Buffer.from(text, "utf8");
    let headEnd = Math.floor(maxUnits * 0.6);
    // 切点落在续字节上说明前一个字符被切开，向前回退到字符起始。
    while (headEnd > 0 && isUtf8ContinuationByte(buffer[headEnd])) headEnd -= 1;
    let tailStart = buffer.length - Math.floor(maxUnits * 0.35);
    // 起点落在续字节上说明该字符的前半被截掉，向后前移到下一个字符起始。
    while (tailStart < buffer.length && isUtf8ContinuationByte(buffer[tailStart])) tailStart += 1;
    const head = buffer.subarray(0, headEnd).toString("utf8");
    const tail = buffer.subarray(tailStart).toString("utf8");
    return `${head}${PROMPT_ELISION_MARKER}${tail}`;
  }
  if (text.length <= maxUnits) return text;
  let headEnd = Math.floor(maxUnits * 0.6);
  // 头段末尾是高代理说明代理对的下半被截掉，回退 1 排除这个高代理。
  if (headEnd > 0 && isHighSurrogate(text.charCodeAt(headEnd - 1))) headEnd -= 1;
  let tailStart = text.length - Math.floor(maxUnits * 0.35);
  // 尾段起点是低代理说明代理对的上半被截掉，前进 1 排除这个低代理。
  if (tailStart < text.length && isLowSurrogate(text.charCodeAt(tailStart))) tailStart += 1;
  const head = text.slice(0, headEnd);
  const tail = text.slice(tailStart);
  return `${head}${PROMPT_ELISION_MARKER}${tail}`;
}

/** 控制提示词长度：Windows 命令行约 32k 字符；Unix 单个 argv 约 128KB。 */
export function clipPrompt(text: string): string {
  return process.platform === "win32"
    ? clipPromptFor(text, 20_000, "units")
    : clipPromptFor(text, 100_000, "bytes");
}

function stderrTail(text: string): string {
  return text.trim() ? text.trim().slice(-500) : "";
}

/**
 * 执行一次 Cursor 纯文本调用：拼 system prompt 与用户 prompt、写隔离配置、
 * 解析 stream-json。抛出的错误都带可定位的中文提示。
 */
export async function callCursorText(
  deps: CursorTextDeps,
  input: CursorTextInput,
): Promise<CursorTextResult> {
  const runner = deps.runner ?? defaultCursorRunner;
  const findCursor = deps.findCursor ?? defaultFindCursor;
  const env = deps.env ?? process.env;
  if (input.signal.aborted) throw new Error("已停止");
  const cursor = findCursor(env);
  if (!cursor) {
    throw new Error("找不到 cursor-agent（Cursor CLI）。请先安装 Cursor CLI。");
  }
  const combined = input.systemPrompt.trim()
    ? `${input.systemPrompt.trim()}\n\n${input.prompt}`
    : input.prompt;
  const prompt = clipPrompt(combined);
  const argv = [
    cursor,
    "-p",
    "--mode", "ask",
    "--output-format", "stream-json",
    "--trust",
    ...(input.model.trim() ? ["--model", input.model.trim()] : []),
    prompt,
  ];
  // 过滤服务端凭据；CURSOR_API_KEY 是 Cursor 的业务密钥，过滤后单独注入
  // （优先用调用方给的 key，否则沿用服务进程里的 CURSOR_API_KEY）。
  const apiKey = input.apiKey?.trim() || env.CURSOR_API_KEY;
  const run = await runner({
    argv,
    env: apiKey ? { ...childEnv(env), CURSOR_API_KEY: apiKey } : childEnv(env),
    timeoutMs: input.timeoutMs,
    signal: input.signal,
  });
  if (run.timedOut) throw new Error("cursor-agent 调用超时");
  if (run.aborted) throw new Error("已停止");
  const parsed = parseCursorStream(run.stdout);
  const stderr = stderrTail(run.stderr);
  if (parsed.error) {
    throw new Error(`cursor-agent 调用失败：${parsed.error}${authNote(`${parsed.error}\n${stderr}`)}${stderr ? `（${stderr}）` : ""}`);
  }
  const result = parsed.result;
  const fromResult = result
    ? [result.result, result.response, result.text].find((value): value is string => typeof value === "string" && value.trim() !== "")
    : undefined;
  if (
    result
    && (result.is_error === true
      || (typeof result.status === "string" && result.status !== "SUCCESS"))
    && !parsed.error
  ) {
    const detail = fromResult ?? `status=${String(result.status ?? "ERROR")}`;
    throw new Error(`cursor-agent 调用失败：${detail}${authNote(`${detail}\n${stderr}`)}${stderr ? `（${stderr}）` : ""}`);
  }
  const raw = run.stdout.trim();
  // 没解析出事件但 stdout 是纯文本时兜底（例如某些版本忽略了 stream-json）。
  const fallback = raw && !raw.startsWith("{") && !raw.startsWith("[") ? raw : "";
  const text = ((fromResult ?? parsed.accumulated) || fallback).trim();
  if (!text) {
    if (isAuthText(stderr) || isAuthText(run.stdout)) {
      throw new Error(`cursor-agent 未登录或 API key 无效：${LOGIN_HINT}`);
    }
    const status = result && typeof result.status === "string" ? result.status : "";
    const detail = status && status !== "SUCCESS" ? `status=${status}` : "";
    throw new Error(`cursor-agent 没有返回内容${detail ? `（${detail}）` : ""}${stderr ? `：${stderr}` : ""}`);
  }
  const usage = mapCursorUsage(result?.usage);
  return { text, ...(usage ? { usage } : {}) };
}
