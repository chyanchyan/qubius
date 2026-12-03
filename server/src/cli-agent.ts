import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { clipPrompt } from "./cursor.js";
import { sanitizeChildEnv } from "./endpoint.js";
import type { CliOutputFormat, ProviderCliConfig, TokenUsage } from "./types.js";

/**
 * 通用 CLI agent 适配层。
 *
 * 用户可以在设置页配置任意本机 CLI（可执行文件、参数模板、工作目录、环境变量、
 * 输出格式），内置 Codex 预设（`codex exec --json`）。本文件只负责「找可执行
 * 文件 → 拼参数 → 起进程 → 解析输出 → 映射用量」，运行时再把它翻译成对话记录。
 *
 * - 执行模型：在会话自己的工作目录里跑 agent 模式，边到边回调正文/工具事件；
 * - 只读辅助（主模型规划、标题总结）：在空临时目录里跑，Codex 预设强制只读沙箱。
 *
 * 参数模板支持 {model}、{prompt}、{cwd} 占位符；没有 {prompt} 时把提示词追加到
 * 参数末尾。Codex 预设按权限补沙箱参数：plan/只读 → `--sandbox read-only`，
 * auto/bypass → 跳过审批和沙箱，其它 → `--sandbox workspace-write`。
 */

export const CLI_AGENT_IDLE_TIMEOUT_MS = 10 * 60_000;

/** Codex CLI 的默认参数；提示词放最后，{model} 在启动时替换。 */
export const CODEX_DEFAULT_ARGS = [
  "exec",
  "--json",
  "--skip-git-repo-check",
  "--model",
  "{model}",
  "{prompt}",
] as const;

export const GENERIC_DEFAULT_ARGS = ["{prompt}"] as const;

export interface CliRunInput {
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** 空转超时：从启动或上一次输出算起。 */
  timeoutMs: number;
  signal: AbortSignal;
  /** 每解析出一行 stdout 就回调一次。 */
  onLine?: (line: string) => void;
}

export interface CliRunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
}

export type CliRunner = (input: CliRunInput) => Promise<CliRunResult>;

export type CliFinder = (command: string, env: NodeJS.ProcessEnv) => string | undefined;

export interface CliAgentDeps {
  runner?: CliRunner;
  findCommand?: CliFinder;
  env?: NodeJS.ProcessEnv;
}

/** 执行期间产生的事件；runtime 把它翻译成对话记录。 */
export type CliAgentEvent =
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "thinking-done" }
  | { kind: "tool-start"; id: string; name: string; input: unknown }
  | { kind: "tool-end"; id: string; ok: boolean; output: string };

export interface CliTurnInput {
  config: ProviderCliConfig;
  /** 会话工作目录；配置里另有 cwd 时以配置为准。 */
  cwd: string;
  model: string;
  prompt: string;
  /** 只读规划：Codex 预设使用只读沙箱。 */
  plan?: boolean;
  /** 项目权限允许跳过确认：Codex 预设跳过审批和沙箱。 */
  force?: boolean;
  timeoutMs?: number;
  signal: AbortSignal;
  onEvent?: (event: CliAgentEvent) => void;
}

export interface CliTurnResult {
  text: string;
  usage?: TokenUsage;
  toolNames: string[];
  sessionId?: string;
  /** CLI 返回的失败原因；undefined 表示成功。 */
  error?: string;
  aborted: boolean;
  timedOut: boolean;
}

export interface CliTextInput {
  config: ProviderCliConfig;
  model: string;
  systemPrompt: string;
  prompt: string;
  timeoutMs: number;
  signal: AbortSignal;
}

export interface CliTextResult {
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

function expandHome(value: string, env: NodeJS.ProcessEnv): string {
  if (value === "~") return env.HOME ?? os.homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(env.HOME ?? os.homedir(), value.slice(2));
  }
  return value;
}

/**
 * 查找可执行文件：带路径分隔符的按路径处理（支持 ~），否则在 PATH 里找。
 * 未找到时返回 undefined，由调用方给出「请先安装 / 填写路径」的提示。
 */
export function findCliExecutable(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const raw = command.trim();
  if (!raw) return undefined;
  const expanded = expandHome(raw, env);
  if (expanded.includes("/") || expanded.includes("\\") || path.isAbsolute(expanded)) {
    return isExecutableFile(expanded) ? expanded : undefined;
  }
  const exts = process.platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  const names = exts.map((ext) => `${expanded}${ext}`);
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  for (const name of names) {
    const local = path.join(env.HOME ?? os.homedir(), ".local", "bin", name);
    if (isExecutableFile(local)) return local;
  }
  return undefined;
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
        onLine(line);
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

/** 真实 runner：在给定 cwd 里起 CLI，按行回调 stdout，空转超时/中止时整组杀掉。 */
export function defaultCliRunner(input: CliRunInput): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(input.argv[0]!, input.argv.slice(1), {
        cwd: input.cwd,
        env: input.env,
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

/** 拼接子进程环境：先过滤服务端令牌，再叠加用户显式配置的变量。 */
function cliEnv(base: NodeJS.ProcessEnv, config: ProviderCliConfig): NodeJS.ProcessEnv {
  return {
    ...sanitizeChildEnv(base),
    ...(config.env ?? {}),
    NO_COLOR: "1",
  };
}

/** 解析配置里的工作目录；相对路径按会话工作区解析。 */
export function resolveCliCwd(config: ProviderCliConfig, baseCwd: string, env: NodeJS.ProcessEnv): string {
  const raw = config.cwd?.trim();
  if (!raw) return baseCwd;
  const expanded = expandHome(raw, env);
  const resolved = path.isAbsolute(expanded) ? expanded : path.resolve(baseCwd, expanded);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`CLI 工作目录不存在：${resolved}`);
  }
  if (!stat.isDirectory()) throw new Error(`CLI 工作目录不是目录：${resolved}`);
  return resolved;
}

function templateArgs(config: ProviderCliConfig): string[] {
  const fallback = config.preset === "codex" ? [...CODEX_DEFAULT_ARGS] : [...GENERIC_DEFAULT_ARGS];
  return config.args.length > 0 ? [...config.args] : fallback;
}

function hasArgument(args: string[], ...names: string[]): boolean {
  return args.some((arg) => names.some((name) => arg === name || arg.startsWith(`${name}=`)));
}

/**
 * 生成最终 argv。占位符替换后按 Codex 预设补 model 和沙箱参数；提示词没有占位符
 * 时追加到末尾，并在它前面插入预设参数，保证提示词始终是最后一个参数。
 */
export function buildCliArgv(
  config: ProviderCliConfig,
  options: {
    model: string;
    prompt: string;
    cwd: string;
    plan?: boolean;
    force?: boolean;
    textOnly?: boolean;
  },
): string[] {
  const prompt = clipPrompt(options.prompt);
  let promptIndex = -1;
  const args = templateArgs(config).map((arg, index) => {
    let next = arg;
    if (next.includes("{prompt}")) {
      promptIndex = index;
      next = next.replaceAll("{prompt}", () => prompt);
    }
    next = next.replaceAll("{model}", () => options.model);
    next = next.replaceAll("{cwd}", () => options.cwd);
    return next;
  });
  if (promptIndex < 0) {
    args.push(prompt);
    promptIndex = args.length - 1;
  }

  if (config.preset === "codex") {
    const extras: string[] = [];
    if (options.model.trim() && !hasArgument(args, "--model", "-m")) {
      extras.push("--model", options.model.trim());
    }
    if (!hasArgument(args, "--skip-git-repo-check")) extras.push("--skip-git-repo-check");
    if (!hasArgument(args, "--sandbox", "--full-auto", "--dangerously-bypass-approvals-and-sandbox")) {
      if (options.textOnly || options.plan) extras.push("--sandbox", "read-only");
      else if (options.force) extras.push("--dangerously-bypass-approvals-and-sandbox");
      else extras.push("--sandbox", "workspace-write");
    }
    if (extras.length > 0) args.splice(promptIndex, 0, ...extras);
    // 提示词以 "-" 开头时可能被当成参数；clap 风格的 CLI 用 -- 结束选项。
    if (prompt.startsWith("-") && !args.includes("--")) {
      const index = args.indexOf(prompt);
      if (index >= 0) args.splice(index, 0, "--");
    }
  }
  return args;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** 把 CLI 的 usage（snake_case / camelCase 混合）映射成 TokenUsage。 */
export function mapCliUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const usage: TokenUsage = {
    input: num(record.input_tokens ?? record.inputTokens),
    output: num(record.output_tokens ?? record.outputTokens),
    cacheRead: num(
      record.cache_read_input_tokens
      ?? record.cached_input_tokens
      ?? record.cacheReadTokens
      ?? record.cache_read_tokens,
    ),
    cacheWrite: num(record.cache_creation_input_tokens ?? record.cacheWriteTokens),
  };
  if (usage.input === 0 && usage.output === 0 && usage.cacheRead === 0 && usage.cacheWrite === 0) {
    return undefined;
  }
  return usage;
}

function clipOutput(text: string): string {
  return text.length > 8000 ? `${text.slice(0, 8000)}\n…（结果过长，已截断）` : text;
}

function textFromContent(value: unknown): string {
  if (!value || typeof value !== "object") return "";
  const record = value as Record<string, unknown>;
  const content = Array.isArray(record.content) ? record.content : [];
  let text = "";
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const item = block as Record<string, unknown>;
    if (item.type === "text" && typeof item.text === "string") text += item.text;
  }
  return text;
}

function itemText(item: Record<string, unknown>): string {
  if (typeof item.text === "string") return item.text;
  if (typeof item.content === "string") return item.content;
  return "";
}

/** 工具输出：command_execution 的 aggregated_output、MCP 的 result 等。 */
function itemOutput(item: Record<string, unknown>): string {
  for (const key of ["aggregated_output", "output", "stderr", "result", "error"] as const) {
    const value = item[key];
    if (typeof value === "string" && value) return clipOutput(value);
  }
  return "";
}

interface ParseState {
  text: string;
  textEmitted: boolean;
  /** 非 JSON 的普通 stdout 行，只在没有任何结构化正文时兜底。 */
  fallback: string;
  resultText?: string;
  streamError?: string;
  usage?: TokenUsage;
  sessionId?: string;
  toolNames: string[];
  startedTools: Set<string>;
}

function toolId(item: Record<string, unknown>, fallback: string): string {
  return typeof item.id === "string" && item.id ? item.id : fallback;
}

/**
 * 解析一条 Codex JSONL 事件；兼容 item.started / item.updated / item.completed
 * 以及旧版的 item.completed 直接给类型的形式。未知事件忽略。
 */
function handleCodexEvent(record: Record<string, unknown>, state: ParseState, emit: (event: CliAgentEvent) => void): void {
  const type = record.type;
  if (type === "thread.started") {
    if (typeof record.thread_id === "string") state.sessionId = record.thread_id;
    return;
  }
  if (type === "turn.completed") {
    const usage = mapCliUsage(record.usage);
    if (usage) state.usage = usage;
    return;
  }
  if (type === "turn.failed" || type === "error") {
    const error = record.error && typeof record.error === "object"
      ? (record.error as Record<string, unknown>).message
      : record.message ?? record.error;
    if (typeof error === "string" && error.trim()) state.streamError = error.trim();
    return;
  }
  if (type !== "item.started" && type !== "item.updated" && type !== "item.completed") return;
  const rawItem = record.item;
  if (!rawItem || typeof rawItem !== "object") return;
  const item = rawItem as Record<string, unknown>;
  const kind = item.type;
  const id = toolId(item, `cli-tool-${state.toolNames.length + 1}`);
  if (kind === "agent_message" || kind === "assistant_message") {
    // 只有完成事件带稳定正文；updated 的增量文本可能重复，跳过。
    if (type !== "item.completed") return;
    const text = itemText(item);
    if (!text) return;
    state.text += text;
    state.textEmitted = true;
    emit({ kind: "text", text });
    return;
  }
  if (kind === "reasoning" || kind === "thinking") {
    if (type !== "item.completed") return;
    const text = itemText(item);
    if (!text) return;
    emit({ kind: "thinking", text });
    emit({ kind: "thinking-done" });
    return;
  }
  if (kind === "command_execution") {
    if (type === "item.started") {
      if (!state.toolNames.includes("Bash")) state.toolNames.push("Bash");
      state.startedTools.add(id);
      emit({ kind: "tool-start", id, name: "Bash", input: { command: item.command ?? "" } });
      return;
    }
    if (type !== "item.completed") return;
    if (!state.startedTools.has(id)) {
      if (!state.toolNames.includes("Bash")) state.toolNames.push("Bash");
      emit({ kind: "tool-start", id, name: "Bash", input: { command: item.command ?? "" } });
    }
    emit({
      kind: "tool-end",
      id,
      ok: typeof item.exit_code === "number" ? item.exit_code === 0 : item.status !== "failed",
      output: itemOutput(item),
    });
    return;
  }
  if (kind === "file_change" || kind === "file_edit") {
    if (type !== "item.completed") return;
    if (!state.toolNames.includes("Edit")) state.toolNames.push("Edit");
    emit({ kind: "tool-start", id, name: "Edit", input: { changes: item.changes ?? item.path ?? null } });
    emit({ kind: "tool-end", id, ok: item.status !== "failed", output: itemOutput(item) });
    return;
  }
  if (kind === "mcp_tool_call") {
    if (type !== "item.completed") return;
    const server = typeof item.server === "string" ? item.server : "";
    const tool = typeof item.tool === "string" ? item.tool : "tool";
    const name = server ? `MCP:${server}/${tool}` : "MCP";
    if (!state.toolNames.includes(name)) state.toolNames.push(name);
    emit({ kind: "tool-start", id, name, input: item.arguments ?? null });
    emit({ kind: "tool-end", id, ok: item.status !== "failed", output: itemOutput(item) });
    return;
  }
  if (kind === "web_search") {
    if (type !== "item.completed") return;
    if (!state.toolNames.includes("WebSearch")) state.toolNames.push("WebSearch");
    emit({ kind: "tool-start", id, name: "WebSearch", input: { query: item.query ?? "" } });
    emit({ kind: "tool-end", id, ok: true, output: itemOutput(item) });
    return;
  }
  if (kind === "error") {
    if (type === "item.completed") {
      const message = itemText(item) || itemOutput(item);
      if (message) state.streamError = message;
    }
  }
}

/** 通用 CLI 的 JSONL：兼容 Claude 风格 assistant / text / result / error。 */
function handleGenericEvent(record: Record<string, unknown>, state: ParseState, emit: (event: CliAgentEvent) => void): void {
  const type = record.type;
  // 有些 CLI 用 Codex 的 item.* 事件，即使预设选了 generic 也按 Codex 解析。
  if (typeof type === "string" && type.startsWith("item.")) {
    handleCodexEvent(record, state, emit);
    return;
  }
  if (type === "assistant" || type === "assistant_message") {
    const text = typeof record.text === "string" ? record.text : textFromContent(record.message);
    if (!text) return;
    state.text += text;
    state.textEmitted = true;
    emit({ kind: "text", text });
    return;
  }
  if (type === "thinking") {
    const text = typeof record.text === "string" ? record.text : "";
    if (!text) return;
    emit({ kind: "thinking", text });
    emit({ kind: "thinking-done" });
    return;
  }
  if (type === "text") {
    if (typeof record.text !== "string" || !record.text) return;
    state.text += record.text;
    state.textEmitted = true;
    emit({ kind: "text", text: record.text });
    return;
  }
  if (type === "result") {
    const text = [record.result, record.response, record.text, record.output]
      .find((value): value is string => typeof value === "string" && value.trim() !== "");
    if (text) state.resultText = text;
    const usage = mapCliUsage(record.usage);
    if (usage) state.usage = usage;
    const error = record.error ?? (record.is_error === true ? record.message : undefined);
    if (typeof error === "string" && error.trim()) state.streamError = error.trim();
    return;
  }
  if (type === "error") {
    const message = record.message ?? record.error;
    if (typeof message === "string" && message.trim()) state.streamError = message.trim();
    return;
  }
  // 只有文本字段的事件（一些 CLI 直接输出 {text:"..."}）。
  if (type === undefined && typeof record.text === "string" && record.text) {
    state.text += record.text;
    state.textEmitted = true;
    emit({ kind: "text", text: record.text });
  }
}

function stderrTail(text: string): string {
  const trimmed = text.trim();
  return trimmed ? trimmed.slice(-500) : "";
}

function isAuthText(text: string): boolean {
  return /auth|login|api[ _-]?key|unauthorized|not logged in|invalid key|401|403/i.test(text);
}

function authNote(text: string): string {
  return isAuthText(text)
    ? "（可能未登录或密钥无效：请在设置页这套 CLI 接口的「环境变量」里配置登录密钥）"
    : "";
}

function missingCommandMessage(command: string): string {
  return `找不到 CLI agent 可执行文件「${command}」。请先安装对应 CLI，或在设置页填写可执行文件的完整路径。`;
}

/**
 * 执行一次 CLI agent 调用：在 cwd 里跑，按输出格式解析事件并回调。
 * 认证/退出码问题按失败返回（不抛异常），超时和启动错误抛异常。
 */
export async function runCliAgentTurn(deps: CliAgentDeps, input: CliTurnInput): Promise<CliTurnResult> {
  const runner = deps.runner ?? defaultCliRunner;
  const findCommand = deps.findCommand ?? findCliExecutable;
  const env = deps.env ?? process.env;
  if (input.signal.aborted) return { text: "", toolNames: [], aborted: true, timedOut: false };
  const executable = findCommand(input.config.command, env);
  if (!executable) throw new Error(missingCommandMessage(input.config.command));
  const cwd = resolveCliCwd(input.config, input.cwd, env);
  const argv = [
    executable,
    ...buildCliArgv(input.config, {
      model: input.model,
      prompt: input.prompt,
      cwd,
      plan: input.plan,
      force: input.force,
    }),
  ];
  const state: ParseState = {
    text: "",
    textEmitted: false,
    fallback: "",
    toolNames: [],
    startedTools: new Set(),
  };
  const emit = (event: CliAgentEvent): void => {
    if (event.kind === "text") {
      state.textEmitted = true;
      if (!event.text) return;
    }
    input.onEvent?.(event);
  };
  const outputFormat: CliOutputFormat = input.config.outputFormat;
  const handleLine = (line: string): void => {
    if (outputFormat === "text") {
      state.text += `${line}\n`;
      emit({ kind: "text", text: `${line}\n` });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // 有的 CLI 把提示/警告写到 stdout；先留着，没有结构化正文时兜底。
      if (!line.startsWith("{") && !line.startsWith("[")) state.fallback += `${line}\n`;
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    const record = parsed as Record<string, unknown>;
    if (input.config.preset === "codex") handleCodexEvent(record, state, emit);
    else handleGenericEvent(record, state, emit);
  };

  const run = await runner({
    argv,
    cwd,
    env: cliEnv(env, input.config),
    timeoutMs: input.timeoutMs ?? CLI_AGENT_IDLE_TIMEOUT_MS,
    signal: input.signal,
    onLine: handleLine,
  });
  if (run.aborted) {
    return { text: state.text.trim(), toolNames: state.toolNames, aborted: true, timedOut: false };
  }
  if (run.timedOut) throw new Error("CLI agent 长时间没有输出，已终止");
  const stderr = stderrTail(run.stderr);
  const streamed = state.text.trim();
  const complete = (state.resultText ?? "").trim();
  const text = complete && complete.length >= streamed.length
    ? complete
    : (streamed || state.fallback.trim());
  const failure = state.streamError
    ?? (run.exitCode !== null && run.exitCode !== 0 && !text
      ? `退出码 ${run.exitCode}${stderr ? `：${stderr}` : ""}`
      : undefined);
  if (failure) {
    return {
      text,
      toolNames: state.toolNames,
      ...(state.sessionId ? { sessionId: state.sessionId } : {}),
      error: `${failure}${authNote(`${failure}\n${stderr}`)}${stderr && !failure.includes(stderr) ? `（${stderr}）` : ""}`,
      aborted: false,
      timedOut: false,
    };
  }
  if (!text) {
    if (run.exitCode === 0) {
      // 成功的轮次可能只有工具调用、没有正文；按成功处理。
      return {
        text: "",
        toolNames: state.toolNames,
        ...(state.sessionId ? { sessionId: state.sessionId } : {}),
        ...(state.usage ? { usage: state.usage } : {}),
        aborted: false,
        timedOut: false,
      };
    }
    throw new Error(`CLI agent 没有返回内容${authNote(`${run.stdout}\n${stderr}`)}${stderr ? `：${stderr}` : ""}`);
  }
  return {
    text,
    toolNames: state.toolNames,
    ...(state.sessionId ? { sessionId: state.sessionId } : {}),
    ...(state.usage ? { usage: state.usage } : {}),
    aborted: false,
    timedOut: false,
  };
}

/**
 * 只读辅助调用：在空临时目录里跑，Codex 预设强制只读沙箱。用于主模型规划、
 * 标题总结这类需要一次纯文本回答、又不该碰会话工作区的场景。
 */
export async function callCliText(deps: CliAgentDeps, input: CliTextInput): Promise<CliTextResult> {
  const runner = deps.runner ?? defaultCliRunner;
  const findCommand = deps.findCommand ?? findCliExecutable;
  const env = deps.env ?? process.env;
  if (input.signal.aborted) throw new Error("已停止");
  const executable = findCommand(input.config.command, env);
  if (!executable) throw new Error(missingCommandMessage(input.config.command));
  const combined = input.systemPrompt.trim()
    ? `${input.systemPrompt.trim()}\n\n${input.prompt}`
    : input.prompt;
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "qubius-cli-"));
  const argv = [
    executable,
    ...buildCliArgv(input.config, {
      model: input.model,
      prompt: combined,
      cwd,
      textOnly: true,
    }),
  ];
  const state: ParseState = {
    text: "",
    textEmitted: false,
    fallback: "",
    toolNames: [],
    startedTools: new Set(),
  };
  const emit = (event: CliAgentEvent): void => {
    if (event.kind === "text") state.textEmitted = true;
  };
  const handleLine = (line: string): void => {
    if (input.config.outputFormat === "text") {
      state.text += `${line}\n`;
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      if (!line.startsWith("{") && !line.startsWith("[")) state.fallback += `${line}\n`;
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    const record = parsed as Record<string, unknown>;
    if (input.config.preset === "codex") handleCodexEvent(record, state, emit);
    else handleGenericEvent(record, state, emit);
  };
  let run: CliRunResult;
  try {
    run = await runner({
      argv,
      cwd,
      env: cliEnv(env, input.config),
      timeoutMs: input.timeoutMs,
      signal: input.signal,
      onLine: handleLine,
    });
  } finally {
    try {
      fs.rmSync(cwd, { recursive: true, force: true });
    } catch {
      // 临时目录清理失败不影响结果。
    }
  }
  if (run.timedOut) throw new Error("CLI agent 调用超时");
  if (run.aborted) throw new Error("已停止");
  const stderr = stderrTail(run.stderr);
  if (state.streamError) {
    throw new Error(`CLI agent 调用失败：${state.streamError}${authNote(`${state.streamError}\n${stderr}`)}${stderr ? `（${stderr}）` : ""}`);
  }
  const complete = (state.resultText ?? "").trim();
  const streamed = state.text.trim();
  const text = complete && complete.length >= streamed.length
    ? complete
    : (streamed || state.fallback.trim());
  if (!text) {
    if (isAuthText(stderr) || isAuthText(run.stdout)) {
      throw new Error(`CLI agent 未登录或密钥无效${authNote(stderr || run.stdout)}${stderr ? `：${stderr}` : ""}`);
    }
    const detail = run.exitCode !== null && run.exitCode !== 0
      ? `退出码 ${run.exitCode}`
      : "";
    throw new Error(`CLI agent 没有返回内容${detail ? `（${detail}）` : ""}${stderr ? `：${stderr}` : ""}`);
  }
  return { text, ...(state.usage ? { usage: state.usage } : {}) };
}
