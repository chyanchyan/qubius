import { spawn } from "node:child_process";
import { clipPrompt, defaultFindCursor, type CursorFinder } from "./cursor.js";
import { sanitizeChildEnv } from "./endpoint.js";
import type { TokenUsage } from "./types.js";

/**
 * Cursor CLI（cursor-agent）的「普通模型」调用。
 *
 * cursor.ts 里的 callCursorText 把 cursor 压成纯文本问答，只用于规划、只读
 * 角色和讨论；这里的 runCursorAgentTurn 走 cursor-agent 默认的 agent 模式，
 * 在会话自己的工作目录里读写文件、执行命令，作为普通执行模型使用。
 *
 * - 不写隔离配置目录：沿用用户自己的 ~/.cursor 配置和登录凭据；
 * - `--trust` 信任工作区；`--force` 只在项目权限允许跳过确认时追加；
 * - 项目权限是 plan 时改用 `--mode plan`，只读规划；
 * - stdout 的 stream-json 按行解析，边到边回调，界面可以实时显示；
 * - 进程放在独立进程组，空转超时或中止时整组杀掉。
 */

/** 默认空转超时：这么久没有任何输出就认为卡死。 */
export const CURSOR_AGENT_IDLE_TIMEOUT_MS = 10 * 60_000;

export interface CursorAgentRunnerInput {
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** 空转超时：从启动或上一次输出算起。 */
  timeoutMs: number;
  signal: AbortSignal;
  /** 每解析出一行 stdout 就回调一次（调用方自己处理 JSON）。 */
  onLine?: (line: string) => void;
}

export interface CursorAgentRunnerResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
}

export type CursorAgentRunner = (input: CursorAgentRunnerInput) => Promise<CursorAgentRunnerResult>;

export interface CursorAgentDeps {
  runner?: CursorAgentRunner;
  findCursor?: CursorFinder;
  env?: NodeJS.ProcessEnv;
}

/** 执行期间产生的事件；runtime 把它翻译成对话记录。 */
export type CursorAgentEvent =
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "thinking-done" }
  | { kind: "tool-start"; id: string; name: string; input: unknown }
  | { kind: "tool-end"; id: string; ok: boolean; output: string };

export interface CursorAgentTurnInput {
  cwd: string;
  model: string;
  prompt: string;
  /** 可选的 Cursor API key；空串/缺省表示继承服务环境的 CURSOR_API_KEY 或登录凭据。 */
  apiKey?: string;
  /** 追加 --force（项目权限允许跳过确认时）。 */
  force?: boolean;
  /** 只读规划：追加 --mode plan。 */
  plan?: boolean;
  timeoutMs?: number;
  signal: AbortSignal;
  onEvent?: (event: CursorAgentEvent) => void;
}

export interface CursorAgentTurnResult {
  text: string;
  usage?: TokenUsage;
  toolNames: string[];
  sessionId?: string;
  /** Cursor 返回的失败原因；undefined 表示成功。 */
  error?: string;
  aborted: boolean;
  timedOut: boolean;
}

interface CursorAgentResultEnvelope {
  subtype?: unknown;
  result?: unknown;
  response?: unknown;
  text?: unknown;
  error?: unknown;
  is_error?: unknown;
  usage?: unknown;
  session_id?: unknown;
}

/** 把 cursor-agent 的 line 粘成完整行；跨 chunk 的半行留到下一次。 */
function lineSplitter(onLine: (line: string) => void): {
  push: (chunk: string) => void;
  flush: () => void;
} {
  let buffer = "";
  return {
    push(chunk) {
      buffer += chunk;
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, "");
        buffer = buffer.slice(index + 1);
        if (line.trim()) onLine(line);
        index = buffer.indexOf("\n");
      }
    },
    flush() {
      const line = buffer.trim();
      buffer = "";
      if (line) onLine(line);
    },
  };
}

/**
 * 真实 runner：在给定 cwd 里启动 cursor-agent，按行回调 stdout，空转超时
 * 或中止时杀掉整个进程组。不能删除 cwd——它是会话自己的 worktree。
 */
export function defaultCursorAgentRunner(input: CursorAgentRunnerInput): Promise<CursorAgentRunnerResult> {
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      // cursor 的 shell 工具会继承环境变量：和 SDK 子进程一样过滤密钥类变量，
      // 但保留显式传入的 CURSOR_API_KEY（它本身匹配 KEY 规则）。
      const cursorKey = input.env.CURSOR_API_KEY;
      const childEnv: NodeJS.ProcessEnv = { ...sanitizeChildEnv(input.env), NO_COLOR: "1" };
      if (cursorKey) childEnv.CURSOR_API_KEY = cursorKey;
      child = spawn(input.argv[0]!, input.argv.slice(1), {
        cwd: input.cwd,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (error) {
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
    const lines = lineSplitter((line) => input.onLine?.(line));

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

    const arm = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        killGroup();
      }, input.timeoutMs);
      timer.unref?.();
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
      lines.flush();
      resolve({ stdout, stderr, exitCode: child.exitCode, timedOut, aborted });
    };

    arm();
    input.signal.addEventListener("abort", onAbort, { once: true });
    if (input.signal.aborted) onAbort();

    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
      arm();
      lines.push(chunk);
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
      arm();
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

/** 工具名映射：Cursor 的 readToolCall / shellToolCall 等转成界面惯用名称。 */
const TOOL_NAMES: Record<string, string> = {
  read: "Read",
  write: "Write",
  edit: "Edit",
  delete: "Delete",
  shell: "Bash",
  grep: "Grep",
  glob: "Glob",
  ls: "LS",
  fetch: "WebFetch",
  search: "WebSearch",
  todo: "TodoWrite",
  mcp: "MCP",
};

function toolDisplayName(raw: string): string {
  const mapped = TOOL_NAMES[raw.toLowerCase()];
  if (mapped) return mapped;
  return raw ? `${raw[0]!.toUpperCase()}${raw.slice(1)}` : "工具";
}

interface ParsedToolCall {
  id: string;
  name: string;
  input: unknown;
  result: unknown;
  hasResult: boolean;
}

/** 从 tool_call 事件里取出工具名、参数、结果；未知结构返回 undefined。 */
function parseToolCall(raw: unknown, fallbackId: string): ParsedToolCall | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    if (!key.endsWith("ToolCall") || !value || typeof value !== "object") continue;
    const call = value as Record<string, unknown>;
    const id = typeof call.toolCallId === "string" && call.toolCallId
      ? call.toolCallId
      : fallbackId;
    return {
      id,
      name: toolDisplayName(key.slice(0, -"ToolCall".length)),
      input: call.args,
      result: call.result,
      hasResult: call.result !== undefined,
    };
  }
  return undefined;
}

/**
 * 工具结果的可展示文本：优先取 success.content / stdout，其它结构退回 JSON。
 * 结果可能很大，截断到 8k，避免把对话记录撑爆。
 */
function toolOutputText(result: unknown): string {
  const clip = (text: string): string => (text.length > 8000 ? `${text.slice(0, 8000)}\n…（结果过长，已截断）` : text);
  if (result === undefined || result === null) return "";
  if (typeof result === "string") return clip(result);
  if (typeof result === "object") {
    const record = result as Record<string, unknown>;
    if (typeof record.content === "string") return clip(record.content);
    if (typeof record.stdout === "string") return clip(record.stdout);
    if (typeof record.error === "string") return clip(record.error);
    const success = record.success;
    if (success && typeof success === "object") {
      const detail = success as Record<string, unknown>;
      if (typeof detail.content === "string") return clip(detail.content);
      if (typeof detail.stdout === "string") return clip(detail.stdout);
    }
    try {
      return clip(JSON.stringify(result));
    } catch {
      return "";
    }
  }
  return clip(String(result));
}

function toolFailed(result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  const record = result as Record<string, unknown>;
  if (record.error !== undefined) return true;
  const success = record.success;
  if (success && typeof success === "object") return (success as Record<string, unknown>).isError === true;
  return false;
}

/** Cursor 的 usage 是 camelCase，映射成 TokenUsage。 */
function mapAgentUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const num = (value: unknown): number => (
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
  );
  const usage = {
    input: num(record.inputTokens ?? record.input_tokens),
    output: num(record.outputTokens ?? record.output_tokens),
    cacheRead: num(record.cacheReadTokens ?? record.cache_read_tokens),
    cacheWrite: num(record.cacheWriteTokens ?? record.cache_creation_tokens),
  };
  if (usage.input === 0 && usage.output === 0 && usage.cacheRead === 0 && usage.cacheWrite === 0) {
    return undefined;
  }
  return usage;
}

function textFromAssistant(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const record = message as Record<string, unknown>;
  const content = Array.isArray(record.content) ? record.content : [];
  let text = "";
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const item = block as Record<string, unknown>;
    if (item.type === "text" && typeof item.text === "string") text += item.text;
  }
  return text;
}

function stderrTail(text: string): string {
  const trimmed = text.trim();
  return trimmed ? trimmed.slice(-500) : "";
}

function loginHint(): string {
  return "请在设置页的「本机 CLI 登录」里登录 Cursor，或给 Cursor 接口填 API key / 设置 CURSOR_API_KEY";
}

function authNote(text: string): string {
  return /auth|login|api[ _-]?key|unauthorized|not logged in|invalid key|401/i.test(text)
    ? `（未登录或 API key 无效：${loginHint()}）`
    : "";
}

/**
 * 执行一次 Cursor agent 调用：覆盖整个工作区（不是临时目录），解析 stream-json
 * 并边到边回调事件。抛出的错误都带可定位的中文提示。
 */
export async function runCursorAgentTurn(
  deps: CursorAgentDeps,
  input: CursorAgentTurnInput,
): Promise<CursorAgentTurnResult> {
  const runner = deps.runner ?? defaultCursorAgentRunner;
  const findCursor = deps.findCursor ?? defaultFindCursor;
  const env = deps.env ?? process.env;
  if (input.signal.aborted) {
    return { text: "", toolNames: [], aborted: true, timedOut: false };
  }
  const cursor = findCursor(env);
  if (!cursor) throw new Error("找不到 cursor-agent（Cursor CLI）。请先安装 Cursor CLI。");
  const argv = [
    cursor,
    "-p",
    "--output-format", "stream-json",
    "--stream-partial-output",
    "--trust",
    ...(input.force ? ["--force"] : []),
    ...(input.plan ? ["--mode", "plan"] : []),
    ...(input.model.trim() ? ["--model", input.model.trim()] : []),
    clipPrompt(input.prompt),
  ];
  const apiKey = input.apiKey?.trim();

  let accumulated = "";
  let sawStreamText = false;
  const toolNames: string[] = [];
  let sessionId: string | undefined;
  let envelope: CursorAgentResultEnvelope | undefined;
  let streamError: string | undefined;

  const emitText = (text: string, streamed: boolean) => {
    if (!text) return;
    accumulated += text;
    if (streamed) sawStreamText = true;
    input.onEvent?.({ kind: "text", text });
  };

  const handleLine = (line: string) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    const record = parsed as Record<string, unknown>;
    const type = record.type;
    if (type === "system" && record.subtype === "init") {
      if (typeof record.session_id === "string") sessionId = record.session_id;
      return;
    }
    if (type === "thinking") {
      if (record.subtype === "delta" && typeof record.text === "string" && record.text) {
        input.onEvent?.({ kind: "thinking", text: record.text });
      } else if (record.subtype === "completed") {
        input.onEvent?.({ kind: "thinking-done" });
      }
      return;
    }
    if (type === "assistant") {
      const text = textFromAssistant(record.message);
      if (!text) return;
      // --stream-partial-output 下：增量事件带 timestamp_ms、不带 model_call_id；
      // 每次模型调用的完整消息带 model_call_id；最后的完整回显没有 timestamp_ms。
      const hasCallId = typeof record.model_call_id === "string";
      const hasTimestamp = typeof record.timestamp_ms === "number";
      if (hasCallId) return;
      if (!hasTimestamp) {
        // 没有流式增量时（旧版本或不支持增量）用完整消息兜底。
        if (!sawStreamText && !accumulated.trim()) emitText(text, false);
        return;
      }
      emitText(text, true);
      return;
    }
    if (type === "tool_call") {
      const tool = parseToolCall(record.tool_call, typeof record.call_id === "string" ? record.call_id : "");
      if (!tool) return;
      if (record.subtype === "started") {
        if (!toolNames.includes(tool.name)) toolNames.push(tool.name);
        input.onEvent?.({
          kind: "tool-start",
          id: tool.id,
          name: tool.name,
          input: tool.input,
        });
        return;
      }
      if (record.subtype === "completed") {
        input.onEvent?.({
          kind: "tool-end",
          id: tool.id,
          ok: !toolFailed(tool.result),
          output: toolOutputText(tool.result),
        });
      }
      return;
    }
    if (type === "error") {
      const message = record.message ?? record.error;
      if (typeof message === "string" && message.trim()) streamError = message.trim();
      return;
    }
    if (type === "result") {
      envelope = record as CursorAgentResultEnvelope;
    }
  };

  const run = await runner({
    argv,
    cwd: input.cwd,
    env: apiKey ? { ...env, CURSOR_API_KEY: apiKey } : env,
    timeoutMs: input.timeoutMs ?? CURSOR_AGENT_IDLE_TIMEOUT_MS,
    signal: input.signal,
    onLine: handleLine,
  });

  if (run.aborted) {
    return { text: accumulated.trim(), toolNames, aborted: true, timedOut: false };
  }
  if (run.timedOut) {
    throw new Error("cursor-agent 长时间没有输出，已终止");
  }

  const stderr = stderrTail(run.stderr);
  const resultText = envelope
    ? [envelope.result, envelope.response, envelope.text]
      .find((value): value is string => typeof value === "string" && value.trim() !== "")
    : undefined;
  const failure = streamError
    ?? (envelope && typeof envelope.error === "string" && envelope.error.trim() ? envelope.error.trim() : undefined)
    ?? (envelope && (
      envelope.is_error === true
      || (typeof envelope.subtype === "string" && envelope.subtype !== "success")
    )
      ? resultText ?? `status=${String(envelope.subtype ?? "ERROR")}`
      : undefined);

  // result 事件里的 result 是这一轮完整回答；比流式累计更可靠，优先用它。
  const streamed = accumulated.trim();
  const complete = (resultText ?? "").trim();
  const text = complete.length >= streamed.length ? complete : streamed;
  if (failure) {
    return {
      text,
      toolNames,
      ...(sessionId ? { sessionId } : {}),
      error: `${failure}${authNote(`${failure}\n${stderr}`)}${stderr ? `（${stderr}）` : ""}`,
      aborted: false,
      timedOut: false,
    };
  }
  const usage = mapAgentUsage(envelope?.usage);
  if (!text) {
    // 成功的轮次可能只有工具调用、没有正文（例如只跑了一条命令）；按成功处理，
    // 工具卡片已经在记录里，不要因为空正文把整轮标成失败。
    const succeeded = envelope !== undefined
      && envelope.is_error !== true
      && (typeof envelope.subtype !== "string" || envelope.subtype === "success");
    if (succeeded) {
      return {
        text: "",
        toolNames,
        ...(sessionId ? { sessionId } : {}),
        ...(usage ? { usage } : {}),
        aborted: false,
        timedOut: false,
      };
    }
    const detail = stderr || `exit=${String(run.exitCode ?? "unknown")}`;
    throw new Error(`cursor-agent 没有返回内容${authNote(`${run.stdout}\n${stderr}`)}${detail ? `：${detail}` : ""}`);
  }
  return {
    text,
    toolNames,
    ...(sessionId ? { sessionId } : {}),
    ...(usage ? { usage } : {}),
    aborted: false,
    timedOut: false,
  };
}
