import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { acquireAgySlot } from "./agy-limit.js";
import { defaultFindAgy, type AgyFinder } from "./agy.js";
import { childEnv } from "./child-env.js";
import type { PermissionLevel } from "./permissions.js";
import { killProcessTree } from "./process-tree.js";
import type { TokenUsage } from "./types.js";

/**
 * Antigravity CLI（agy）的「普通模型」调用。
 *
 * agy.ts 里的 callAgyText 把 agy 压成纯文本问答，只用于规划、只读角色、
 * 讨论发言和标题总结；这里的 runAgyAgentTurn 走 agy 的无头 agent 模式，
 * 在会话自己的工作目录里读写文件、执行命令，作为普通执行模型使用。
 *
 * 无头 stream-json 输入在一个进程里可以连续处理多轮（stdin 每行一条 user
 * 事件），所以运行中的会话通过 AgyAgentSession 复用一个 agy 进程，不必每条
 * 消息都重新启动整套 Antigravity 运行时；会话停止/配置切换/空闲释放时关闭
 * 进程树。单轮调用（prl-role 执行角色等）仍然按需创建临时会话，用完即关。
 *
 * 复用本机已登录的 Antigravity CLI（不读取或转发 OAuth token），参数上：
 * - `--input-format stream-json --output-format stream-json` 一条 stdin 消息驱动一轮；
 * - `--disable-slash-commands` 避免提示词内容被当作 slash/skill 展开；
 * - 按项目权限映射 `--mode` / `--dangerously-skip-permissions`；
 * - stdout 的 NDJSON 按行解析：init / step_update / result，边到边回调；
 * - 进程放在独立进程组，空转超时或中止时整组杀掉（Windows 用 taskkill /T）。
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

/** 可被持久会话复用的 agy 子进程接口；Node ChildProcess 满足它，测试可注入假进程。 */
export interface AgyAgentProcess {
  pid?: number;
  stdin: Writable | null;
  stdout: Readable | null;
  stderr: Readable | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: string, listener: (...args: any[]) => void): unknown;
}

export interface AgyAgentSpawnInput {
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export type AgyAgentSpawn = (input: AgyAgentSpawnInput) => AgyAgentProcess;

export interface AgyAgentDeps {
  runner?: AgyAgentRunner;
  /** 持久会话使用的子进程实现；缺省真实 spawn，测试可注入假进程。 */
  spawnProcess?: AgyAgentSpawn;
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

export interface AgyAgentSessionOptions {
  cwd: string;
  model: string;
  permission?: PermissionLevel;
}

export interface AgyAgentSessionTurnInput {
  prompt: string;
  timeoutMs?: number;
  signal: AbortSignal;
  onEvent?: (event: AgyAgentEvent) => void;
}

export interface AgyAgentSession {
  runTurn(input: AgyAgentSessionTurnInput): Promise<AgyAgentTurnResult>;
  /** 结束并回收 agy 进程树；之后不能再用，重复调用是幂等的。 */
  close(): void;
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

/** 真实持久/一次性会话共用的子进程启动方式。 */
export function defaultAgyAgentSpawn(input: AgyAgentSpawnInput): AgyAgentProcess {
  return spawn(input.argv[0]!, input.argv.slice(1), {
    cwd: input.cwd,
    env: input.env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  }) as unknown as AgyAgentProcess;
}

/**
 * 真实 runner：在会话自己的工作目录里启动 agy，按行回调 stdout，空转超时
 * 或中止时杀掉整个进程组。不能删除 cwd——它是会话自己的 worktree。
 * 保留给注入 runner 的单轮调用兼容路径；默认路径使用持久会话。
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
      killProcessTree(child.pid, () => {
        try {
          child.kill("SIGKILL");
        } catch {
          // 进程可能已经退出；清理失败不影响结果。
        }
      });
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

interface AgyTurnState {
  conversationId?: string;
  accumulated: string;
  toolNames: string[];
  startedTools: Set<string>;
  endedTools: Set<string>;
  stepUsage: TokenUsage;
  result?: AgyAgentResultEnvelope;
  onEvent?: (event: AgyAgentEvent) => void;
}

function createTurnState(onEvent?: (event: AgyAgentEvent) => void): AgyTurnState {
  return {
    accumulated: "",
    toolNames: [],
    startedTools: new Set<string>(),
    endedTools: new Set<string>(),
    stepUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...(onEvent ? { onEvent } : {}),
  };
}

/**
 * 解析一行 stdout；收到 result 事件时返回 true，调用方据此结算这一轮。
 * 每轮的状态（toolNames、用量、正文）各自独立，跨轮只复用同一个进程。
 */
function handleTurnLine(state: AgyTurnState, line: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object") return false;
  const record = parsed as Record<string, unknown>;
  const event = record.event;

  if (event === "init") {
    if (typeof record.conversation_id === "string" && record.conversation_id) {
      state.conversationId = record.conversation_id;
    }
    return false;
  }

  if (event === "step_update") {
    const raw = record.step_update;
    if (!raw || typeof raw !== "object") return false;
    const step = raw as Record<string, unknown>;
    if (typeof step.conversation_id === "string" && step.conversation_id && !state.conversationId) {
      state.conversationId = step.conversation_id;
    }
    const stepType = typeof step.step_type === "string" ? step.step_type : "";
    const stepState = typeof step.state === "string" ? step.state : "";
    if (stepType === "agent_response") {
      const delta = typeof step.text_delta === "string" ? step.text_delta : "";
      if (delta) {
        state.accumulated += delta;
        state.onEvent?.({ kind: "text", text: delta });
      }
      // DONE 上的 usage 是单次模型调用用量；只在 result 没有 usage 时兜底求和。
      if (stepState === "DONE") addUsage(state.stepUsage, step.usage);
      return false;
    }
    if (stepType !== "tool" && stepType !== "subagent") return false;
    const stepIndex = typeof step.step_index === "number" ? step.step_index : undefined;
    const id = stepIndex !== undefined
      ? `agy-step-${stepIndex}`
      : `agy-tool-${state.toolNames.length + 1}`;
    const info = step.tool_info && typeof step.tool_info === "object"
      ? step.tool_info as Record<string, unknown>
      : {};
    const name = (typeof info.name === "string" && info.name.trim())
      || (typeof step.tool_name === "string" && step.tool_name.trim())
      || (stepType === "subagent" ? "Subagent" : "工具");
    if (stepState === "ACTIVE") {
      if (!state.startedTools.has(id)) {
        state.startedTools.add(id);
        if (!state.toolNames.includes(name)) state.toolNames.push(name);
        state.onEvent?.({
          kind: "tool-start",
          id,
          name,
          input: info.parameters ?? step.subagent_info ?? {},
        });
      }
      return false;
    }
    if (stepState === "DONE" || stepState === "ERROR") {
      if (!state.startedTools.has(id)) {
        state.startedTools.add(id);
        if (!state.toolNames.includes(name)) state.toolNames.push(name);
        state.onEvent?.({
          kind: "tool-start",
          id,
          name,
          input: info.parameters ?? step.subagent_info ?? {},
        });
      }
      if (!state.endedTools.has(id)) {
        state.endedTools.add(id);
        const failed = stepState === "ERROR" || info.error !== undefined;
        state.onEvent?.({
          kind: "tool-end",
          id,
          ok: !failed,
          output: toolOutputText(info, step),
        });
      }
    }
    return false;
  }

  if (event === "result") {
    const envelope = record.result && typeof record.result === "object"
      ? record.result as Record<string, unknown>
      : {};
    state.result = envelope as AgyAgentResultEnvelope;
    if (typeof state.result.conversation_id === "string" && state.result.conversation_id) {
      state.conversationId = state.result.conversation_id;
    }
    return true;
  }

  return false;
}

interface TurnOutcome {
  stdout: string;
  stderr: string;
  aborted: boolean;
  timedOut: boolean;
}

/** 把一轮累积的解析结果按既有约定翻译成返回值或错误。 */
function buildTurnResult(state: AgyTurnState, run: TurnOutcome): AgyAgentTurnResult {
  const { conversationId, toolNames, result } = state;
  if (run.aborted) {
    return {
      text: state.accumulated.trim(),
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
  const streamed = state.accumulated.trim();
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
    ?? (state.stepUsage.input + state.stepUsage.output + state.stepUsage.cacheRead > 0
      ? state.stepUsage
      : undefined);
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

function agyAgentArgv(
  agy: string,
  model: string,
  permission: PermissionLevel | undefined,
): string[] {
  const trimmedModel = model.trim();
  return [
    agy,
    ...agyAgentModeArgs(permission ?? "acceptEdits"),
    "--disable-slash-commands",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    ...(trimmedModel ? ["--model", trimmedModel] : []),
  ];
}

function abortedAgentResult(): AgyAgentTurnResult {
  return { text: "", toolNames: [], aborted: true, timedOut: false };
}

/**
 * 用注入的 runner 执行单轮调用（旧接口兼容路径与测试用）。
 */
async function runTurnWithRunner(
  runner: AgyAgentRunner,
  findAgy: AgyFinder,
  env: NodeJS.ProcessEnv,
  input: AgyAgentTurnInput,
): Promise<AgyAgentTurnResult> {
  if (input.signal.aborted) return abortedAgentResult();
  const agy = findAgy(env);
  if (!agy) throw new Error("找不到 agy（Antigravity CLI）。请先安装 Antigravity CLI。");
  const argv = agyAgentArgv(agy, input.model, input.permission);
  const payload = `${JSON.stringify({ event: "user", message: { content: input.prompt } })}\n`;
  const state = createTurnState(input.onEvent);
  const release = await acquireAgySlot(input.signal);
  if (!release) return abortedAgentResult();
  let run: AgyAgentRunnerResult;
  try {
    if (input.signal.aborted) return abortedAgentResult();
    run = await runner({
      argv,
      cwd: input.cwd,
      env: childEnv(env),
      stdin: payload,
      timeoutMs: input.timeoutMs ?? AGY_AGENT_IDLE_TIMEOUT_MS,
      signal: input.signal,
      onLine: (line) => {
        handleTurnLine(state, line);
      },
    });
  } finally {
    release();
  }
  return buildTurnResult(state, {
    stdout: run.stdout,
    stderr: run.stderr,
    aborted: run.aborted,
    timedOut: run.timedOut,
  });
}

interface ActiveTurn {
  state: AgyTurnState;
  resolve: (result: AgyAgentTurnResult) => void;
  reject: (error: Error) => void;
  stdout: string;
  stderr: string;
  timer?: ReturnType<typeof setTimeout>;
  arm: () => void;
  signal: AbortSignal;
  onAbort: () => void;
}

const MAX_STDERR_CHARS = 16_000;

/**
 * 一个持久 agy 进程；顺序处理多轮消息，进程异常退出后下一轮自动重建。
 * stream-json 模式下一个进程就是一段连续对话，因此只能给同一个会话复用。
 */
class PersistentAgyAgentSession implements AgyAgentSession {
  private child?: AgyAgentProcess;
  private activeTurn?: ActiveTurn;
  private busy = false;
  private closed = false;
  private lines = this.createLineSplitter();

  constructor(
    private readonly deps: AgyAgentDeps,
    private readonly options: AgyAgentSessionOptions,
  ) {}

  private createLineSplitter(): ReturnType<typeof lineSplitter> {
    return lineSplitter((line) => {
      this.handleOutputLine(line);
    });
  }

  private handleOutputLine(line: string): void {
    const turn = this.activeTurn;
    if (!turn) return;
    if (turn.stdout.length < MAX_STDERR_CHARS) {
      turn.stdout += `${line}\n`;
    }
    if (handleTurnLine(turn.state, line)) {
      this.finishTurn(turn, { aborted: false, timedOut: false });
    }
  }

  private armActiveTurn(): void {
    this.activeTurn?.arm();
  }

  private ensureProcess(): AgyAgentProcess {
    if (this.child) return this.child;
    if (this.closed) throw new Error("agy 会话已关闭");
    const env = this.deps.env ?? process.env;
    const findAgy = this.deps.findAgy ?? defaultFindAgy;
    const agy = findAgy(env);
    if (!agy) throw new Error("找不到 agy（Antigravity CLI）。请先安装 Antigravity CLI。");
    const spawnProcess = this.deps.spawnProcess ?? defaultAgyAgentSpawn;
    const argv = agyAgentArgv(agy, this.options.model, this.options.permission);
    const child = spawnProcess({
      argv,
      cwd: this.options.cwd,
      env: { ...childEnv(env), NO_COLOR: "1" },
    });
    this.child = child;
    this.lines = this.createLineSplitter();
    child.stdout?.setEncoding?.("utf8");
    child.stderr?.setEncoding?.("utf8");
    child.stdin?.on("error", () => {});
    child.stdout?.on("data", (chunk: string) => {
      if (this.child !== child) return;
      this.armActiveTurn();
      this.lines.push(chunk);
    });
    child.stderr?.on("data", (chunk: string) => {
      if (this.child !== child) return;
      const turn = this.activeTurn;
      if (turn) {
        this.armActiveTurn();
        if (turn.stderr.length < MAX_STDERR_CHARS) turn.stderr += chunk;
      }
    });
    child.on("error", (error: unknown) => {
      if (this.child !== child) return;
      const message = error instanceof Error ? error.message : String(error);
      const turn = this.activeTurn;
      this.child = undefined;
      if (turn) turn.stderr += `\n${message}`;
      this.lines.flush();
      if (turn && this.activeTurn === turn) {
        this.finishTurn(turn, { aborted: false, timedOut: false });
      }
    });
    child.on("close", () => {
      if (this.child !== child) return;
      const turn = this.activeTurn;
      this.child = undefined;
      this.lines.flush();
      if (turn && this.activeTurn === turn) {
        this.finishTurn(turn, { aborted: false, timedOut: false });
      }
    });
    return child;
  }

  private killCurrentProcess(): void {
    const child = this.child;
    if (!child) return;
    this.child = undefined;
    killProcessTree(child.pid, () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // 进程可能已经退出；清理失败不影响本轮结果。
      }
    });
  }

  private finishTurn(turn: ActiveTurn, outcome: { aborted: boolean; timedOut: boolean }): void {
    if (this.activeTurn !== turn) return;
    this.activeTurn = undefined;
    if (turn.timer) {
      clearTimeout(turn.timer);
      turn.timer = undefined;
    }
    turn.signal.removeEventListener("abort", turn.onAbort);
    try {
      const result = buildTurnResult(turn.state, {
        stdout: turn.stdout,
        stderr: turn.stderr,
        aborted: outcome.aborted,
        timedOut: outcome.timedOut,
      });
      turn.resolve(result);
    } catch (error) {
      turn.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private startTurn(input: AgyAgentSessionTurnInput): Promise<AgyAgentTurnResult> {
    return new Promise((resolve, reject) => {
      let child: AgyAgentProcess;
      try {
        child = this.ensureProcess();
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      const timeoutMs = input.timeoutMs ?? AGY_AGENT_IDLE_TIMEOUT_MS;
      const payload = `${JSON.stringify({ event: "user", message: { content: input.prompt } })}\n`;
      const state = createTurnState(input.onEvent);
      const turn: ActiveTurn = {
        state,
        resolve,
        reject,
        stdout: "",
        stderr: "",
        arm: () => {},
        signal: input.signal,
        onAbort: () => {},
      };
      this.activeTurn = turn;
      turn.arm = () => {
        if (this.activeTurn !== turn) return;
        if (turn.timer) clearTimeout(turn.timer);
        turn.timer = setTimeout(() => {
          if (this.activeTurn !== turn) return;
          this.killCurrentProcess();
          this.finishTurn(turn, { aborted: false, timedOut: true });
        }, timeoutMs);
      };
      turn.onAbort = () => {
        if (this.activeTurn !== turn) return;
        this.killCurrentProcess();
        this.finishTurn(turn, { aborted: true, timedOut: false });
      };
      input.signal.addEventListener("abort", turn.onAbort, { once: true });
      if (input.signal.aborted) {
        turn.onAbort();
        return;
      }
      turn.arm();
      try {
        if (!child.stdin) throw new Error("agy 进程没有 stdin");
        child.stdin.write(payload);
      } catch (error) {
        turn.stderr += `\n${error instanceof Error ? error.message : String(error)}`;
        this.killCurrentProcess();
        this.finishTurn(turn, { aborted: false, timedOut: false });
      }
    });
  }

  async runTurn(input: AgyAgentSessionTurnInput): Promise<AgyAgentTurnResult> {
    if (this.closed) throw new Error("agy 会话已关闭");
    if (this.busy) throw new Error("上一轮 agy 调用尚未结束");
    if (input.signal.aborted) return abortedAgentResult();
    this.busy = true;
    try {
      const release = await acquireAgySlot(input.signal);
      if (!release) return abortedAgentResult();
      try {
        if (this.closed) return abortedAgentResult();
        if (input.signal.aborted) return abortedAgentResult();
        return await this.startTurn(input);
      } finally {
        release();
      }
    } finally {
      this.busy = false;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const turn = this.activeTurn;
    this.killCurrentProcess();
    if (turn) this.finishTurn(turn, { aborted: true, timedOut: false });
  }
}

/** 创建一个绑定到工作目录/模型/权限的持久 agy 会话。 */
export function createAgyAgentSession(
  deps: AgyAgentDeps,
  options: AgyAgentSessionOptions,
): AgyAgentSession {
  return new PersistentAgyAgentSession(deps, options);
}

/**
 * 执行一次 agy agent 调用：在会话工作区（不是临时目录）里运行，解析 NDJSON
 * 并边到边回调事件。抛出的错误都带可定位的中文提示。
 *
 * 没有注入 runner 时内部使用一次性持久会话（用完即关），参数与环境处理与
 * 持久会话完全一致；运行中的会话由 runtime 创建 AgyAgentSession 跨轮复用。
 */
export async function runAgyAgentTurn(
  deps: AgyAgentDeps,
  input: AgyAgentTurnInput,
): Promise<AgyAgentTurnResult> {
  const findAgy = deps.findAgy ?? defaultFindAgy;
  const env = deps.env ?? process.env;
  if (deps.runner) return runTurnWithRunner(deps.runner, findAgy, env, input);
  if (input.signal.aborted) return abortedAgentResult();
  const session = createAgyAgentSession(deps, {
    cwd: input.cwd,
    model: input.model,
    ...(input.permission !== undefined ? { permission: input.permission } : {}),
  });
  try {
    return await session.runTurn({
      prompt: input.prompt,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      signal: input.signal,
      ...(input.onEvent ? { onEvent: input.onEvent } : {}),
    });
  } finally {
    session.close();
  }
}
