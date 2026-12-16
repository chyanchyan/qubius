import { spawn } from "node:child_process";
import { defaultFindAgy, type AgyFinder } from "./agy.js";
import { childEnv } from "./child-env.js";
import type { PermissionLevel } from "./permissions.js";
import type { TokenUsage } from "./types.js";

/**
 * Antigravity CLI（agy）的「普通模型」调用。
 *
 * agy.ts 里的 callAgyText 把 agy 压成纯文本问答，只用于规划、只读角色、
 * 讨论发言和标题总结；这里的 runAgyAgentTurn 走 agy 的无头 agent 模式，
 * 在会话自己的工作目录里读写文件、执行命令，作为普通执行模型使用。
 *
 * 复用本机已登录的 Antigravity CLI（不读取或转发 OAuth token），参数上：
 * - `--input-format stream-json --output-format stream-json` 一条 stdin 消息驱动一轮；
 * - `--disable-slash-commands` 避免提示词内容被当作 slash/skill 展开；
 * - 按项目权限映射 `--mode` / `--dangerously-skip-permissions`；
 * - stdout 的 NDJSON 按行解析：init / step_update / result，边到边回调；
 * - 进程放在独立进程组，空转超时或中止时整组杀掉。
 */

/** 默认空转超时：这么久没有任何输出就认为卡死。 */
export const AGY_AGENT_IDLE_TIMEOUT_MS = 10 * 60_000;

export interface AgyAgentRunnerInput {
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** 写到 stdin 后立即关闭；stream-json 模式一条 user 消息一轮。 */
  stdin: string;
  /** 空转超时：从启动或上一次输出算起。 */
  timeoutMs: number;
  signal: AbortSignal;
  /** 每解析出一行 stdout 就回调一次（调用方自己处理 JSON）。 */
  onLine?: (line: string) => void;
}

export interface AgyAgentRunnerResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
}

export type AgyAgentRunner = (input: AgyAgentRunnerInput) => Promise<AgyAgentRunnerResult>;

export interface AgyAgentDeps {
  runner?: AgyAgentRunner;
  findAgy?: AgyFinder;
  env?: NodeJS.ProcessEnv;
}

/** 执行期间产生的事件；runtime 把它翻译成对话记录。 */
export type AgyAgentEvent =
  | { kind: "text"; text: string }
  | { kind: "tool-start"; id: string; name: string; input: unknown }
  | { kind: "tool-end"; id: string; ok: boolean; output: string };

export interface AgyAgentTurnInput {
  cwd: string;
  model: string;
  prompt: string;
  /** 项目权限级别；缺省按 acceptEdits。 */
  permission?: PermissionLevel;
  timeoutMs?: number;
  signal: AbortSignal;
  onEvent?: (event: AgyAgentEvent) => void;
}

export interface AgyAgentTurnResult {
  text: string;
  usage?: TokenUsage;
  toolNames: string[];
  conversationId?: string;
  /** agy 返回的失败原因；undefined 表示成功。 */
  error?: string;
  aborted: boolean;
  timedOut: boolean;
}

interface AgyAgentResultEnvelope {
  conversation_id?: unknown;
  status?: unknown;
  response?: unknown;
  error?: unknown;
  usage?: unknown;
  denied_actions?: unknown;
}

/** 把 stdout 粘成完整行；跨 chunk 的半行留到下一次。 */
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
 * 真实 runner：在会话自己的工作目录里启动 agy，按行回调 stdout，空转超时
 * 或中止时杀掉整个进程组。不能删除 cwd——它是会话自己的 worktree。
 */
export function defaultAgyAgentRunner(input: AgyAgentRunnerInput): Promise<AgyAgentRunnerResult> {
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      // 和只读调用一样过滤服务端令牌/密钥类变量，保留 PATH、HOME 和代理。
      child = spawn(input.argv[0]!, input.argv.slice(1), {
        cwd: input.cwd,
        env: { ...childEnv(input.env), NO_COLOR: "1" },
        stdio: ["pipe", "pipe", "pipe"],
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
    child.stdin?.on("error", () => {});
    child.stdin?.end(input.stdin);
  });
}

/**
 * 项目权限到 agy 执行参数的映射：
 * - plan → `--mode plan`（只读规划）
 * - acceptEdits → `--mode accept-edits`（自动改文件，命令仍询问；无头下被拒绝）
 * - auto → `--mode auto`（自动批准安全的编辑和命令，不可逆操作仍询问/拒绝）
 * - bypassPermissions → `--mode auto --dangerously-skip-permissions`（全部放行）
 * - default → 不传模式，交给 agy 自己的无头默认策略
 */
export function agyAgentModeArgs(permission: PermissionLevel | undefined): string[] {
  switch (permission) {
    case "plan":
      return ["--mode", "plan"];
    case "acceptEdits":
      return ["--mode", "accept-edits"];
    case "auto":
      return ["--mode", "auto"];
    case "bypassPermissions":
      return ["--mode", "auto", "--dangerously-skip-permissions"];
    default:
      return [];
  }
}

function clipText(text: string): string {
  return text.length > 8000 ? `${text.slice(0, 8000)}\n…（结果过长，已截断）` : text;
}

function jsonText(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

/** 工具结果的可展示文本：优先 output，其次 error.message，最后退回 JSON 摘要。 */
function toolOutputText(info: Record<string, unknown>, step: Record<string, unknown>): string {
  if (typeof info.output === "string") return clipText(info.output);
  if (info.output !== undefined) {
    const text = jsonText(info.output);
    if (text) return clipText(text);
  }
  const error = info.error;
  if (error && typeof error === "object") {
    const message = (error as Record<string, unknown>).message;
    if (typeof message === "string" && message.trim()) return clipText(message);
    const text = jsonText(error);
    if (text) return clipText(text);
  } else if (typeof error === "string" && error.trim()) {
    return clipText(error);
  }
  if (step.subagent_info && typeof step.subagent_info === "object") {
    const text = jsonText(step.subagent_info);
    if (text) return clipText(text);
  }
  return "";
}

/** 只返回非全 0 的 usage；agy 的 usage 是 snake_case，cacheWrite 恒为 0。 */
function mapAgentUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const num = (value: unknown): number => (
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
  );
  const usage: TokenUsage = {
    input: num(record.input_tokens),
    output: num(record.output_tokens),
    cacheRead: num(record.cache_read_tokens),
    cacheWrite: 0,
  };
  if (usage.input === 0 && usage.output === 0 && usage.cacheRead === 0) return undefined;
  return usage;
}

function addUsage(total: TokenUsage, raw: unknown): void {
  const usage = mapAgentUsage(raw);
  if (!usage) return;
  total.input += usage.input;
  total.output += usage.output;
  total.cacheRead += usage.cacheRead;
}

function authNote(text: string): string {
  return /auth|login|credential|signed in|sign in/i.test(text)
    ? "（未登录：请在设置页「Antigravity（agy）登录」里登录）"
    : "";
}

function stderrTail(text: string): string {
  const trimmed = text.trim();
  return trimmed ? trimmed.slice(-500) : "";
}

/** result.error 可能是字符串或对象；统一转成可展示文本。 */
function errorText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (value && typeof value === "object") return jsonText(value).trim();
  return "";
}

/** denied_actions 里可能是字符串，也可能是 {action, display_name} 对象。 */
function deniedActionsText(raw: unknown): string {
  if (!Array.isArray(raw)) return "";
  const names: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) names.push(item.trim());
    else if (item && typeof item === "object") {
      const record = item as Record<string, unknown>;
      const label = [record.action, record.display_name]
        .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
        .join(" ");
      if (label) names.push(label);
    }
  }
  return [...new Set(names)].join("、").slice(0, 300);
}

/**
 * 执行一次 agy agent 调用：在会话工作区（不是临时目录）里运行，解析 NDJSON
 * 并边到边回调事件。抛出的错误都带可定位的中文提示。
 */
export async function runAgyAgentTurn(
  deps: AgyAgentDeps,
  input: AgyAgentTurnInput,
): Promise<AgyAgentTurnResult> {
  const runner = deps.runner ?? defaultAgyAgentRunner;
  const findAgy = deps.findAgy ?? defaultFindAgy;
  const env = deps.env ?? process.env;
  if (input.signal.aborted) {
    return { text: "", toolNames: [], aborted: true, timedOut: false };
  }
  const agy = findAgy(env);
  if (!agy) throw new Error("找不到 agy（Antigravity CLI）。请先安装 Antigravity CLI。");
  const model = input.model.trim();
  const argv = [
    agy,
    ...agyAgentModeArgs(input.permission ?? "acceptEdits"),
    "--disable-slash-commands",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    ...(model ? ["--model", model] : []),
  ];
  const payload = `${JSON.stringify({ event: "user", message: { content: input.prompt } })}\n`;

  let conversationId: string | undefined;
  let accumulated = "";
  const toolNames: string[] = [];
  const startedTools = new Set<string>();
  const endedTools = new Set<string>();
  const stepUsage: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let result: AgyAgentResultEnvelope | undefined;

  const handleLine = (line: string): void => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    const record = parsed as Record<string, unknown>;
    const event = record.event;

    if (event === "init") {
      if (typeof record.conversation_id === "string" && record.conversation_id) {
        conversationId = record.conversation_id;
      }
      return;
    }

    if (event === "step_update") {
      const raw = record.step_update;
      if (!raw || typeof raw !== "object") return;
      const step = raw as Record<string, unknown>;
      if (typeof step.conversation_id === "string" && step.conversation_id && !conversationId) {
        conversationId = step.conversation_id;
      }
      const stepType = typeof step.step_type === "string" ? step.step_type : "";
      const state = typeof step.state === "string" ? step.state : "";
      if (stepType === "agent_response") {
        const delta = typeof step.text_delta === "string" ? step.text_delta : "";
        if (delta) {
          accumulated += delta;
          input.onEvent?.({ kind: "text", text: delta });
        }
        // DONE 上的 usage 是单次模型调用用量；只在 result 没有 usage 时兜底求和。
        if (state === "DONE") addUsage(stepUsage, step.usage);
        return;
      }
      if (stepType !== "tool" && stepType !== "subagent") return;
      const stepIndex = typeof step.step_index === "number" ? step.step_index : undefined;
      const id = stepIndex !== undefined
        ? `agy-step-${stepIndex}`
        : `agy-tool-${toolNames.length + 1}`;
      const info = step.tool_info && typeof step.tool_info === "object"
        ? step.tool_info as Record<string, unknown>
        : {};
      const name = (typeof info.name === "string" && info.name.trim())
        || (typeof step.tool_name === "string" && step.tool_name.trim())
        || (stepType === "subagent" ? "Subagent" : "工具");
      if (state === "ACTIVE") {
        if (!startedTools.has(id)) {
          startedTools.add(id);
          if (!toolNames.includes(name)) toolNames.push(name);
          input.onEvent?.({
            kind: "tool-start",
            id,
            name,
            input: info.parameters ?? step.subagent_info ?? {},
          });
        }
        return;
      }
      if (state === "DONE" || state === "ERROR") {
        if (!startedTools.has(id)) {
          startedTools.add(id);
          if (!toolNames.includes(name)) toolNames.push(name);
          input.onEvent?.({
            kind: "tool-start",
            id,
            name,
            input: info.parameters ?? step.subagent_info ?? {},
          });
        }
        if (!endedTools.has(id)) {
          endedTools.add(id);
          const failed = state === "ERROR" || info.error !== undefined;
          input.onEvent?.({
            kind: "tool-end",
            id,
            ok: !failed,
            output: toolOutputText(info, step),
          });
        }
      }
      return;
    }

    if (event === "result") {
      const envelope = record.result && typeof record.result === "object"
        ? record.result as Record<string, unknown>
        : {};
      result = envelope as AgyAgentResultEnvelope;
      if (typeof result.conversation_id === "string" && result.conversation_id) {
        conversationId = result.conversation_id;
      }
    }
  };

  const run = await runner({
    argv,
    cwd: input.cwd,
    env: childEnv(env),
    stdin: payload,
    timeoutMs: input.timeoutMs ?? AGY_AGENT_IDLE_TIMEOUT_MS,
    signal: input.signal,
    onLine: handleLine,
  });

  if (run.aborted) {
    return {
      text: accumulated.trim(),
      toolNames,
      ...(conversationId ? { conversationId } : {}),
      aborted: true,
      timedOut: false,
    };
  }
  if (run.timedOut) throw new Error("agy 长时间没有输出，已终止");

  const stderr = stderrTail(run.stderr);
  if (!result) {
    throw new Error(
      `agy 没有返回结果${authNote(`${run.stdout}\n${stderr}`)}${stderr ? `：${stderr}` : ""}`,
    );
  }

  const status = typeof result.status === "string" ? result.status : "";
  const response = typeof result.response === "string" ? result.response : "";
  const complete = response.trim();
  const streamed = accumulated.trim();
  const text = complete || streamed;
  const base = {
    text,
    toolNames,
    ...(conversationId ? { conversationId } : {}),
  };

  if (status !== "SUCCESS") {
    const err = errorText(result.error) || `status=${status || "UNKNOWN"}`;
    return {
      ...base,
      error: `${err}${authNote(`${err}\n${stderr}`)}${stderr && !err.includes(stderr) ? `（${stderr}）` : ""}`,
      aborted: false,
      timedOut: false,
    };
  }

  const usage = mapAgentUsage(result.usage)
    ?? (stepUsage.input + stepUsage.output + stepUsage.cacheRead > 0 ? stepUsage : undefined);
  if (!text) {
    // 成功的轮次可能只有工具调用、没有正文（例如只跑了一条命令）；按成功处理，
    // 工具卡片已经在记录里，不要因为空正文把整轮标成失败。
    const denied = deniedActionsText(result.denied_actions);
    if (denied) {
      return {
        ...base,
        error: `agy 没有返回内容（被拒绝的操作：${denied}）`,
        aborted: false,
        timedOut: false,
      };
    }
    return {
      ...base,
      ...(usage ? { usage } : {}),
      aborted: false,
      timedOut: false,
    };
  }
  return {
    ...base,
    ...(usage ? { usage } : {}),
    aborted: false,
    timedOut: false,
  };
}
