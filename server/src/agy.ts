import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { acquireAgySlot } from "./agy-limit.js";
import { childEnv } from "./child-env.js";
import { killProcessTree } from "./process-tree.js";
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
 *
 * qubius 只把 agy 当作纯文本模型使用。`--mode plan` 在同时禁用 slash 展开时
 * 不保证生效（agy 会提示 no effect），所以真正的硬限制是两层：
 * 1. `--settings` 传入会话级 permissions.deny，拒绝文件/命令/网络/MCP 操作；
 * 2. 临时工作区里的 PreToolUse hook 对任何工具调用直接返回 deny。
 * 即使将来 agy 新增了权限命名空间之外的工具，hook 也会把它们全部挡住。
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
 * agy 的权限拒绝规则：文件读写、命令、网络、MCP 和沙箱外执行全部拒绝。
 * 这是「纯文本问答」的第一道闸；模型仍可能看到工具并尝试调用，第二道闸是
 * 临时工作区里的 PreToolUse hook（见 prepareAgyTextOnlyWorkspace）。
 */
export const AGY_TEXT_ONLY_DENY_RULES = [
  "read_file(*)",
  "write_file(*)",
  "read_url(*)",
  "execute_url(*)",
  "command(*)",
  "mcp(*)",
  "unsandboxed(*)",
] as const;

/** 传给 --settings 的会话级设置；agy 不会把它写进用户的 settings.json。 */
export function agyTextOnlySettings(): string {
  return JSON.stringify({
    permissions: {
      allow: [],
      ask: [],
      deny: [...AGY_TEXT_ONLY_DENY_RULES],
    },
  });
}

/**
 * PreToolUse hook 脚本：读取 stdin 后无条件返回 deny。脚本继承 qubius 的
 * Node 运行环境，不依赖任何外部文件；agy 通过 sh -c / cmd /c 调用它。
 */
const AGY_TEXT_ONLY_HOOK_SCRIPT = `let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  process.stdout.write(JSON.stringify({
    decision: "deny",
    reason: "qubius 把 agy 限制为纯文本问答：禁止调用任何工具",
  }));
});
`;

/** hooks 命令由 shell 执行，给可能带空格的 Node 路径加上引号。 */
function shellQuoted(value: string): string {
  if (process.platform === "win32") return `"${value.replace(/"/g, '""')}"`;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * 在 agy 的临时工作区写 .agents/hooks.json 和拒绝脚本。
 *
 * agy 只从工作区（cwd 到仓库根）和 ~/.gemini/config 发现 hook；hook 命令的
 * 工作目录是 hooks.json 所在目录，所以脚本放在同一个 .agents 目录里。
 * 这里对所有工具（matcher "*"）返回 deny，连 permissions 命名空间之外的
 * 内置工具（提问、子 agent、搜索等）也一并挡住。
 */
export function prepareAgyTextOnlyWorkspace(cwd: string): void {
  const dir = path.join(cwd, ".agents");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "deny-all.mjs"), AGY_TEXT_ONLY_HOOK_SCRIPT, "utf8");
  const hooks = {
    "qubius-text-only": {
      PreToolUse: [{
        matcher: "*",
        hooks: [{
          type: "command",
          command: `${shellQuoted(process.execPath)} ./deny-all.mjs`,
          timeout: 10,
        }],
      }],
    },
  };
  fs.writeFileSync(path.join(dir, "hooks.json"), `${JSON.stringify(hooks, null, 2)}\n`, "utf8");
}

/**
 * 用 child_process.spawn 起一次 agy。cwd 固定指向新建的空临时目录，
 * 避免 agy 读写调用方的工作区；临时目录里同时写入禁止工具的 hook。
 * 进程放到独立进程组，超时或中止时整组杀掉。
 */
export function defaultAgyRunner(input: AgyRunInput): Promise<AgyRunResult> {
  return new Promise((resolve, reject) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "qubius-agy-"));
    try {
      prepareAgyTextOnlyWorkspace(cwd);
    } catch (error) {
      fs.rmSync(cwd, { recursive: true, force: true });
      reject(error);
      return;
    }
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
      killProcessTree(child.pid, () => {
        try {
          child.kill("SIGKILL");
        } catch {
          // 进程可能已经退出；清理失败不影响结果。
        }
      });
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
  const release = await acquireAgySlot(input.signal);
  if (!release) throw new Error("已停止");
  let run: AgyRunResult;
  try {
    if (input.signal.aborted) throw new Error("已停止");
    run = await runner({
      argv: [
        agy,
        // 禁用 slash/skill 展开，避免把提示词里的文本当成命令执行；plan 模式
        // 继续传，作为老版本 agy 的额外只读约束（新版本与禁用 slash 同用时
        // 不生效，真正起作用的是下面的 permissions 和临时工作区 hook）。
        "--mode", "plan",
        "--disable-slash-commands",
        // 会话级权限：拒绝所有文件/命令/网络/MCP 操作，保证 agy 只做文本问答。
        "--settings", agyTextOnlySettings(),
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--model", input.model,
      ],
      stdin: payload,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
      // 子进程只需要 PATH/HOME 等基础变量，不继承服务端令牌和密钥。
      env: childEnv(env),
    });
  } finally {
    release();
  }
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
