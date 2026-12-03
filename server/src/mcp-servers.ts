import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeFileAtomic } from "./atomic-file.js";
import type { AppConfig } from "./config.js";
import { isInside } from "./permissions.js";

/**
 * MCP 服务器管理页的数据层。
 *
 * Claude Code 自身从这些位置读取 MCP 配置：
 * - 用户级：`<CLAUDE_CONFIG_DIR>/.claude.json`（默认 `~/.claude.json`）顶层 `mcpServers`；
 * - 项目本地：同一个文件里 `projects[<项目路径>].mcpServers`；
 * - 项目级：`<项目>/.mcp.json` 的 `mcpServers`。
 *
 * 本模块只读写这三个位置，不改变它们的语义；编辑 command/args/env 时保留条目的
 * 其它字段（type、timeout、headers 等）。启用/停用状态存在 qubius 数据目录，
 * 由运行时在启动 query 时转成 `disallowedTools`（见 runtime.ts），不会修改源文件。
 * 因此停用只对之后启动或重启的 qubius 对话生效，且 Claude CLI 仍可能启动服务器
 * 进程，只是模型看不到也用不了它的工具。
 */

export const MCP_SECRET_MASK = "********";

const MAX_NAME_CHARS = 64;
const MAX_COMMAND_CHARS = 4096;
const MAX_ARGS = 256;
const MAX_ARG_CHARS = 8192;
const MAX_ENV_ENTRIES = 128;
const MAX_ENV_KEY_CHARS = 256;
const MAX_ENV_VALUE_CHARS = 16384;
const MAX_URL_CHARS = 65536;
const ENV_KEY_RE = /^[^\s=]+$/;
const STATE_FILE = "mcp-servers.json";

export type McpDomainKind = "user" | "local" | "project";
export type McpServerType = "stdio" | "sse" | "http" | "ws" | "sdk" | "unknown";

export interface McpDomain {
  id: string;
  kind: McpDomainKind;
  label: string;
  /** 项目域和项目本地域的 project id。 */
  projectId?: string;
  /** 配置文件路径（`~/.claude.json` 或项目的 `.mcp.json`）。 */
  path: string;
  /** 能否在这里编辑条目；配置损坏或项目域文件是软链时为 false。 */
  writable: boolean;
  /** 能否删除条目；只有项目 `.mcp.json` 支持删除。 */
  deletable: boolean;
  /** 文件是否存在；不存在时列表为空。 */
  available: boolean;
  /** 文件读不出来时的原因（例如 JSON 损坏）。 */
  error?: string;
}

export interface McpEnvEntry {
  key: string;
  /** 只返回掩码；真实值不会经读取接口返回。 */
  value: string;
}

export interface McpServerSummary {
  /** 稳定 id：`<域 id>/<服务器名>`。 */
  id: string;
  domain: string;
  name: string;
  type: McpServerType;
  command?: string;
  args: string[];
  env: McpEnvEntry[];
  url?: string;
  /** 能否编辑 command/args/env；目前只有 stdio 类型可编辑。 */
  editable: boolean;
  /** 不可编辑时的说明。 */
  readonlyReason?: string;
  deletable: boolean;
  enabled: boolean;
  path: string;
  updatedAt?: string;
  /** 条目本身格式不完整时给出原因，列表仍然展示它。 */
  error?: string;
}

export interface McpList {
  domains: McpDomain[];
  servers: McpServerSummary[];
  /** 编辑时回传这个值表示“沿用原值”，注意不要把它当成真实 env。 */
  mask: string;
}

export interface McpServerPatch {
  command: string;
  args: string[];
  /** 键集合就是保存后的 env；值等于掩码时保留原值。 */
  env: Record<string, string>;
  expectedUpdatedAt?: string;
}

export class McpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface McpOptions {
  config: Pick<AppConfig, "projects">;
  /** Claude 配置目录；测试时指向临时目录。缺省取 `$CLAUDE_CONFIG_DIR`。 */
  configDir?: string;
  /** 全局配置文件；缺省由 configDir 推导。 */
  globalConfigFile?: string;
  disabled?: ReadonlySet<string>;
}

/** `<CLAUDE_CONFIG_DIR>/.claude.json` 或 `~/.claude.json`。 */
export function defaultClaudeConfigFile(): string {
  const dir = process.env.CLAUDE_CONFIG_DIR?.trim();
  return path.join(dir ? path.resolve(dir) : os.homedir(), ".claude.json");
}

function globalFile(options: McpOptions): string {
  if (options.globalConfigFile) return path.resolve(options.globalConfigFile);
  const dir = options.configDir?.trim();
  return dir ? path.join(path.resolve(dir), ".claude.json") : defaultClaudeConfigFile();
}

export function mcpServerKey(domainId: string, name: string): string {
  return `${domainId}/${name}`;
}

/** 三个来源域；顺序就是页面分组顺序。 */
export function mcpDomains(options: McpOptions): McpDomain[] {
  const file = globalFile(options);
  const domains: McpDomain[] = [{
    id: "user",
    kind: "user",
    label: "用户级",
    path: file,
    writable: true,
    deletable: false,
    available: false,
  }];
  for (const project of options.config.projects) {
    domains.push({
      id: `project:${project.id}`,
      kind: "project",
      label: `${project.name} · .mcp.json`,
      projectId: project.id,
      path: path.join(project.path, ".mcp.json"),
      writable: true,
      deletable: true,
      available: false,
    });
    domains.push({
      id: `local:${project.id}`,
      kind: "local",
      label: `${project.name} · 项目本地`,
      projectId: project.id,
      path: file,
      writable: true,
      deletable: false,
      available: false,
    });
  }
  for (const domain of domains) {
    if (domain.kind === "user" || domain.kind === "local") {
      domain.available = fileReadable(domain.path) && fileExists(domain.path);
      if (fileExists(domain.path) && !fileReadable(domain.path)) {
        domain.writable = false;
        domain.error = "全局配置文件不可读";
      }
      continue;
    }
    const project = options.config.projects.find((item) => item.id === domain.projectId);
    // 项目可能来自不可信仓库：`.mcp.json` 是软链时一律不读不写，避免把读写
    // 引到项目目录之外。项目目录本身是软链时 isInside 会按 realpath 判断。
    if (!project || !isInside(project.path, domain.path)) {
      domain.writable = false;
      domain.error = "项目目录不可用";
      continue;
    }
    if (isSymbolicLink(domain.path)) {
      domain.writable = false;
      domain.available = false;
      domain.error = ".mcp.json 是符号链接，已拒绝读取和写入";
      continue;
    }
    domain.available = fileExists(domain.path);
  }
  return domains;
}

/** 合并列出三个来源的服务器；单个文件损坏只影响该域，不拖垮整页。 */
export function listMcpServers(options: McpOptions): McpList {
  const disabled = options.disabled ?? new Set<string>();
  const domains = mcpDomains(options);
  const servers: McpServerSummary[] = [];
  for (const domain of domains) {
    if (domain.kind === "project" && domain.error) continue;
    const loaded = loadDomainFile(domain, options);
    if (loaded.error) {
      domain.error = loaded.error;
      domain.writable = false;
      continue;
    }
    for (const [name, raw] of Object.entries(loaded.servers)) {
      servers.push(describeServer(domain, name, raw, loaded.updatedAt, disabled));
    }
  }
  return { domains, servers, mask: MCP_SECRET_MASK };
}

/** 读取单个服务器的真实配置（未掩码），供连通性测试使用；不会返回给前端。 */
export function readMcpServerRaw(
  options: McpOptions,
  domainId: string,
  name: string,
): { domain: McpDomain; raw: Record<string, unknown>; updatedAt?: string } {
  const domain = findWritableDomain(options, domainId);
  const loaded = loadDomainFile(domain, options);
  if (loaded.error) throw new McpError(400, loaded.error);
  const raw = loaded.servers[name];
  if (raw === undefined) throw new McpError(404, "没有这个 MCP 服务器");
  return { domain, raw: bodyRecord(raw), ...(loaded.updatedAt ? { updatedAt: loaded.updatedAt } : {}) };
}

/** 更新 stdio 条目的 command/args/env；保留条目上的其它字段。 */
export function writeMcpServer(
  options: McpOptions,
  domainId: string,
  name: string,
  patch: McpServerPatch,
): McpServerSummary {
  const domain = findWritableDomain(options, domainId);
  const loaded = loadDomainFile(domain, options);
  if (loaded.error) throw new McpError(400, loaded.error);
  const existing = loaded.servers[name];
  if (existing === undefined) throw new McpError(404, "没有这个 MCP 服务器");
  const raw = bodyRecord(existing);
  if (raw.command === undefined && raw.url !== undefined) {
    throw new McpError(400, "URL 类型的 MCP 服务器不能在这里编辑");
  }
  if (patch.expectedUpdatedAt !== undefined) {
    if (loaded.updatedAt !== patch.expectedUpdatedAt) {
      throw new McpError(409, "MCP 配置文件已被其它会话修改，请刷新后再保存");
    }
  }
  const command = validateCommand(patch.command);
  const args = validateArgs(patch.args);
  const previousEnv = stringRecord(raw.env);
  const env = mergeEnv(patch.env, previousEnv);
  const next: Record<string, unknown> = { ...raw, command, args };
  if (Object.keys(env).length > 0) next.env = env;
  else delete next.env;
  loaded.servers[name] = next;
  writeDomainFile(domain, loaded, options);
  return describeServer(domain, name, next, updatedAtOf(domain), options.disabled ?? new Set());
}

/** 删除条目；只允许项目 `.mcp.json`，避免误删用户级/项目本地配置。 */
export function deleteMcpServer(
  options: McpOptions,
  domainId: string,
  name: string,
  expectedUpdatedAt?: string,
): void {
  const domain = findWritableDomain(options, domainId);
  if (domain.kind !== "project") {
    throw new McpError(403, "只有项目 .mcp.json 里的条目支持删除");
  }
  const loaded = loadDomainFile(domain, options);
  if (loaded.error) throw new McpError(400, loaded.error);
  if (loaded.servers[name] === undefined) throw new McpError(404, "没有这个 MCP 服务器");
  if (expectedUpdatedAt !== undefined && loaded.updatedAt !== expectedUpdatedAt) {
    throw new McpError(409, "MCP 配置文件已被其它会话修改，请刷新后再删除");
  }
  delete loaded.servers[name];
  writeDomainFile(domain, loaded, options);
}

/**
 * 停用状态存在 `<dataDir>/mcp-servers.json`：
 * `{ "disabled": ["user/github", "project:qubius/foo"] }`。
 * 运行时按项目取名字转成 `disallowedTools`，因此只影响新启动（或下一轮重启）的
 * query，不会中断正在进行的对话。
 */
export class McpSettings {
  private disabled = new Set<string>();

  constructor(private readonly dataDir: string) {
    this.disabled = loadDisabled(dataDir);
  }

  snapshot(): ReadonlySet<string> {
    return new Set(this.disabled);
  }

  isEnabled(domainId: string, name: string): boolean {
    return !this.disabled.has(mcpServerKey(domainId, name));
  }

  setEnabled(domainId: string, name: string, enabled: boolean): void {
    const key = mcpServerKey(domainId, name);
    const had = this.disabled.has(key);
    if (enabled) this.disabled.delete(key);
    else this.disabled.add(key);
    if (had === !enabled) return;
    saveDisabled(this.dataDir, this.disabled);
  }

  /** 条目被删除后清掉残留的停用记录。 */
  forget(domainId: string, name: string): void {
    if (!this.disabled.delete(mcpServerKey(domainId, name))) return;
    saveDisabled(this.dataDir, this.disabled);
  }

  /**
   * 某个项目的会话应该屏蔽哪些 MCP 服务器名（用户级 + 该项目本地 + 该项目
   * `.mcp.json`）。Claude 的 `disallowedTools` 只按服务器名匹配，同名服务器
   * 在多个来源里只能一起停用。
   */
  disabledNamesForProject(projectId: string): string[] {
    const out = new Set<string>();
    for (const key of this.disabled) {
      const slash = key.indexOf("/");
      if (slash <= 0) continue;
      const domain = key.slice(0, slash);
      const name = key.slice(slash + 1);
      if (domain === "user" || domain === `project:${projectId}` || domain === `local:${projectId}`) {
        out.add(name);
      }
    }
    return [...out];
  }
}

export interface McpTestResult {
  ok: boolean;
  durationMs: number;
  /** stdio 或 HTTP 的协议版本。 */
  protocolVersion?: string;
  serverInfo?: { name?: string; version?: string };
  /** tools/list 拿到的工具名（最多 100 个）；服务器不返回时省略。 */
  tools?: string[];
  toolCount?: number;
  /** 失败摘要（已隐去 env 值）。 */
  error?: string;
}

/**
 * 启动一次 MCP 服务器并完成 initialize 握手，然后尽力列一下工具。
 * 只用于连通性检查：无论成功失败都会结束子进程。
 */
export async function testMcpServer(
  options: McpOptions,
  domainId: string,
  name: string,
  testOptions: { timeoutMs?: number } = {},
): Promise<McpTestResult> {
  const { domain, raw } = readMcpServerRaw(options, domainId, name);
  const timeoutMs = Math.min(Math.max(testOptions.timeoutMs ?? 10_000, 100), 60_000);
  if (typeof raw.url === "string" && raw.url.trim()) {
    return testHttpServer(raw, timeoutMs);
  }
  if (typeof raw.command === "string" && raw.command.trim()) {
    return testStdioServer(raw, {
      timeoutMs,
      cwd: domain.kind === "project" || domain.kind === "local"
        ? options.config.projects.find((item) => item.id === domain.projectId)?.path
        : undefined,
    });
  }
  return { ok: false, durationMs: 0, error: "这个条目没有 command 或 url，无法测试" };
}

interface StdioTestOptions {
  timeoutMs: number;
  cwd?: string;
}

/**
 * 按 MCP stdio 传输（换行分隔的 JSON-RPC）完成握手。
 * 不依赖 @modelcontextprotocol/sdk，避免为一个测试接口引入新依赖。
 */
function testStdioServer(raw: Record<string, unknown>, options: StdioTestOptions): Promise<McpTestResult> {
  const started = Date.now();
  const command = expandVars(raw.command as string);
  const args = (Array.isArray(raw.args) ? raw.args : [])
    .filter((item): item is string => typeof item === "string")
    .map(expandVars);
  const env = { ...process.env } as Record<string, string>;
  for (const [key, value] of Object.entries(stringRecord(raw.env))) {
    env[key] = expandVars(value);
  }
  const secrets = Object.values(stringRecord(raw.env)).filter((value) => value.length >= 3);

  return new Promise<McpTestResult>((resolve) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    let toolsTimer: NodeJS.Timeout | undefined;
    let deadline: NodeJS.Timeout | undefined;
    let child: ReturnType<typeof spawn> | undefined;
    let initMessage: { protocolVersion?: string; serverInfo?: { name?: string; version?: string } } = {};

    const finish = (result: McpTestResult): void => {
      if (settled) return;
      settled = true;
      if (deadline) clearTimeout(deadline);
      if (toolsTimer) clearTimeout(toolsTimer);
      child?.removeAllListeners();
      child?.on("error", () => {});
      child?.stdout?.removeAllListeners();
      child?.stdout?.on("error", () => {});
      child?.stderr?.removeAllListeners();
      child?.stderr?.on("error", () => {});
      try {
        child?.stdin?.end();
      } catch {
        // 进程可能已经退出。
      }
      try {
        child?.kill("SIGTERM");
      } catch {
        // Windows 或已退出的进程可能不支持。
      }
      // 给服务器一点退出时间，避免测试请求长期占用句柄。
      setTimeout(() => {
        try {
          child?.kill("SIGKILL");
        } catch {
          // 忽略。
        }
      }, 500).unref?.();
      resolve({
        ...result,
        durationMs: Date.now() - started,
        ...(result.error ? { error: redact(String(result.error), secrets) } : {}),
      });
    };
    const fail = (message: string): void => finish({ ok: false, durationMs: 0, error: message });

    const send = (message: Record<string, unknown>): void => {
      if (!child?.stdin || child.stdin.destroyed || child.stdin.writableEnded) return;
      try {
        child.stdin.write(`${JSON.stringify(message)}\n`);
      } catch (error) {
        fail(`写入 MCP 服务器失败：${errorText(error)}`);
      }
    };

    const handleMessage = (message: Record<string, unknown>): void => {
      if (message.id === 1) {
        if (message.error) {
          fail(`initialize 失败：${errorText(message.error)}`);
          return;
        }
        send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
        send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
        // 握手成功已经说明连通；工具列表只再等一小段，避免服务器不支持而拖满超时。
        toolsTimer = setTimeout(() => {
          finish({
            ok: true,
            durationMs: 0,
            ...(initMessage.protocolVersion ? { protocolVersion: initMessage.protocolVersion } : {}),
            ...(initMessage.serverInfo ? { serverInfo: initMessage.serverInfo } : {}),
          });
        }, Math.min(2000, options.timeoutMs));
        return;
      }
      if (message.id === 2) {
        const result = bodyRecord(message.result);
        const tools = Array.isArray(result.tools)
          ? result.tools
            .map((tool) => bodyRecord(tool).name)
            .filter((toolName): toolName is string => typeof toolName === "string")
          : [];
        finish({
          ok: true,
          durationMs: 0,
          ...(initMessage.protocolVersion ? { protocolVersion: initMessage.protocolVersion } : {}),
          ...(initMessage.serverInfo ? { serverInfo: initMessage.serverInfo } : {}),
          tools: tools.slice(0, 100),
          toolCount: tools.length,
        });
        return;
      }
      // 服务器主动发的通知或日志：忽略。
    };

    const onLine = (line: string): void => {
      const text = line.trim();
      if (!text || !text.startsWith("{")) return;
      let message: unknown;
      try {
        message = JSON.parse(text);
      } catch {
        return;
      }
      if (!message || typeof message !== "object" || Array.isArray(message)) return;
      const record = message as Record<string, unknown>;
      if (record.id === 1 && record.result) {
        const result = bodyRecord(record.result);
        initMessage = {
          ...(typeof result.protocolVersion === "string" ? { protocolVersion: result.protocolVersion } : {}),
          ...(serverInfo(result.serverInfo) ? { serverInfo: serverInfo(result.serverInfo)! } : {}),
        };
      }
      handleMessage(record);
    };

    try {
      child = spawn(command, args, {
        cwd: options.cwd && isDirectory(options.cwd) ? options.cwd : undefined,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        // Windows 上 npx 等命令是 .cmd，必须经 shell 才能启动。
        shell: process.platform === "win32",
        windowsHide: true,
      });
    } catch (error) {
      fail(`无法启动命令 ${command}：${errorText(error)}`);
      return;
    }

    child.stdin?.on("error", () => {});
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});
    child.on("error", (error) => {
      fail(`无法启动命令 ${command}：${errorText(error)}`);
    });
    child.on("exit", (code, signal) => {
      if (settled) return;
      const tail = stderr.trim().slice(-1500);
      fail(
        `MCP 服务器已退出（${signal ? `信号 ${signal}` : `退出码 ${code ?? "未知"}`}）`
          + (tail ? `：${tail}` : ""),
      );
    });
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
      let index = stdout.indexOf("\n");
      while (index >= 0) {
        const line = stdout.slice(0, index);
        stdout = stdout.slice(index + 1);
        onLine(line);
        index = stdout.indexOf("\n");
      }
      // 防御性上限：异常服务器一直刷日志时不要无限占内存。
      if (stdout.length > 1024 * 1024) stdout = stdout.slice(-64 * 1024);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-4096);
    });

    deadline = setTimeout(() => {
      fail(`初始化超时（${options.timeoutMs} ms）`);
    }, options.timeoutMs);

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "qubius", version: "mcp-manager" },
      },
    });
  });
}

/** 极简 Streamable HTTP / SSE 握手；只检查 initialize 是否成功。 */
async function testHttpServer(raw: Record<string, unknown>, timeoutMs: number): Promise<McpTestResult> {
  const started = Date.now();
  const url = expandVars(String(raw.url));
  // HTTP 服务器的凭据通常在 headers 里；同样不能在失败摘要里回显。
  const secrets = [
    ...Object.values(stringRecord(raw.env)),
    ...Object.values(stringRecord(raw.headers)),
  ].filter((value) => value.length >= 3);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  for (const [key, value] of Object.entries(stringRecord(raw.headers))) {
    headers[key] = expandVars(value);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "qubius", version: "mcp-manager" },
        },
      }),
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) {
      return {
        ok: false,
        durationMs: Date.now() - started,
        error: redact(`服务器返回 HTTP ${response.status}${text.trim() ? `：${text.trim().slice(0, 500)}` : ""}`, secrets),
      };
    }
    const message = parseRpcResponse(text, response.headers.get("content-type") ?? "");
    if (!message) {
      return { ok: false, durationMs: Date.now() - started, error: "服务器没有返回可识别的 JSON-RPC 响应" };
    }
    if (message.error) {
      return { ok: false, durationMs: Date.now() - started, error: redact(`initialize 失败：${errorText(message.error)}`, secrets) };
    }
    const result = bodyRecord(message.result);
    return {
      ok: true,
      durationMs: Date.now() - started,
      ...(typeof result.protocolVersion === "string" ? { protocolVersion: result.protocolVersion } : {}),
      ...(serverInfo(result.serverInfo) ? { serverInfo: serverInfo(result.serverInfo)! } : {}),
    };
  } catch (error) {
    const aborted = controller.signal.aborted;
    return {
      ok: false,
      durationMs: Date.now() - started,
      error: redact(aborted ? `初始化超时（${timeoutMs} ms）` : `请求失败：${errorText(error)}`, secrets),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 支持 JSON 和 SSE（`data: {...}`）两种响应体。 */
function parseRpcResponse(text: string, contentType: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (contentType.includes("text/event-stream")) {
    for (const line of trimmed.split(/\r?\n/)) {
      const match = /^data:\s*(.+)$/.exec(line);
      if (!match?.[1]) continue;
      try {
        const parsed = JSON.parse(match[1]) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // 继续看下一行。
      }
    }
    return undefined;
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.find((item) => item && typeof item === "object") as Record<string, unknown> | undefined;
    }
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

interface LoadedFile {
  servers: Record<string, unknown>;
  raw?: string;
  updatedAt?: string;
  error?: string;
}

function loadDomainFile(domain: McpDomain, options: McpOptions): LoadedFile {
  if (domain.kind === "project" && domain.error) return { servers: {}, error: domain.error };
  const file = domain.path;
  if (!fileExists(file)) return { servers: {} };
  let raw: string;
  try {
    // 有些编辑器会写 BOM；解析前去掉，写回时不需要保留。
    raw = fs.readFileSync(file, "utf8").replace(/^﻿/, "");
  } catch (error) {
    return { servers: {}, error: `无法读取 ${file}：${errorText(error)}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { servers: {}, raw, error: `${file} 不是合法的 JSON：${errorText(error)}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { servers: {}, raw, error: `${file} 的顶层必须是 JSON 对象` };
  }
  const data = parsed as Record<string, unknown>;
  const servers = domain.kind === "user"
    ? data.mcpServers
    : domain.kind === "local"
      ? projectRecord(data, options, domain.projectId)?.mcpServers
      : data.mcpServers;
  if (servers === undefined) return { servers: {}, raw, updatedAt: updatedAtOf(domain) };
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
    return { servers: {}, raw, error: `${file} 里的 mcpServers 必须是对象` };
  }
  return {
    servers: { ...(servers as Record<string, unknown>) },
    raw,
    updatedAt: updatedAtOf(domain),
  };
}

function writeDomainFile(domain: McpDomain, loaded: LoadedFile, options: McpOptions): void {
  const file = domain.path;
  if (domain.kind === "project") {
    // 写入前再挡一次软链：列表读取和保存之间文件可能被换掉。
    if (isSymbolicLink(file)) throw new McpError(400, ".mcp.json 是符号链接，拒绝写入");
    writeJson(file, { ...parsedDocument(loaded.raw, file), mcpServers: loaded.servers }, loaded.raw);
    return;
  }
  if (domain.kind === "user") {
    writeJson(file, { ...parsedDocument(loaded.raw, file), mcpServers: loaded.servers }, loaded.raw);
    return;
  }
  const project = options.config.projects.find((item) => item.id === domain.projectId);
  if (!project) throw new McpError(404, "项目不存在");
  writeLocalServerFile(file, loaded.raw, projectKeyForWrite(loaded.raw, project.path), loaded.servers);
}

/** 读出原文件的顶层对象；损坏时拒绝覆盖，避免把整份配置写没。 */
function parsedDocument(raw: string | undefined, file: string): Record<string, unknown> {
  if (raw === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new McpError(400, `${file} 不是合法的 JSON，拒绝覆盖`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new McpError(400, `${file} 的顶层必须是 JSON 对象，拒绝覆盖`);
  }
  return { ...(parsed as Record<string, unknown>) };
}

/** 项目本地域写回时需要的额外上下文。 */
function writeLocalServerFile(
  file: string,
  raw: string | undefined,
  projectKey: string,
  servers: Record<string, unknown>,
): void {
  const data = parsedDocument(raw, file);
  const projects = bodyRecord(data.projects);
  const entry = bodyRecord(projects[projectKey]);
  projects[projectKey] = { ...entry, mcpServers: servers };
  data.projects = projects;
  writeJson(file, data, raw);
}

/** 保留原文件的缩进和结尾换行；原子写入并强制 0600。 */
function writeJson(file: string, data: Record<string, unknown>, raw: string | undefined): void {
  const indent = raw !== undefined ? detectIndent(raw) : "  ";
  const trailing = raw !== undefined && !raw.endsWith("\n") ? "" : "\n";
  writeFileAtomic(file, `${JSON.stringify(data, null, indent)}${trailing}`, { mode: 0o600 });
}

function detectIndent(raw: string): string {
  const match = /\n([ \t]+)"/.exec(raw);
  if (!match?.[1]) return "  ";
  // Tab 缩进或被缩进过的字符串值也可能命中；只接受纯缩进字符。
  return /^[ \t]+$/.test(match[1]) ? match[1] : "  ";
}

function findWritableDomain(options: McpOptions, domainId: string): McpDomain {
  const domain = mcpDomains(options).find((item) => item.id === domainId);
  if (!domain) throw new McpError(404, "没有这个 MCP 来源");
  if (!domain.writable) throw new McpError(403, domain.error ?? "这个来源是只读的");
  return domain;
}

function describeServer(
  domain: McpDomain,
  name: string,
  raw: unknown,
  updatedAt: string | undefined,
  disabled: ReadonlySet<string>,
): McpServerSummary {
  const record = bodyRecord(raw);
  const type = serverType(record);
  const command = typeof record.command === "string" ? record.command : undefined;
  const args = Array.isArray(record.args)
    ? record.args.filter((item): item is string => typeof item === "string")
    : [];
  const env = Object.entries(stringRecord(record.env))
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key]) => ({ key, value: MCP_SECRET_MASK }));
  const url = typeof record.url === "string" ? record.url : undefined;
  const summary: McpServerSummary = {
    id: mcpServerKey(domain.id, name),
    domain: domain.id,
    name,
    type,
    args,
    env,
    editable: type === "stdio" && command !== undefined && domain.writable,
    deletable: domain.deletable,
    enabled: !disabled.has(mcpServerKey(domain.id, name)),
    path: domain.path,
  };
  if (command !== undefined) summary.command = command;
  if (url !== undefined) summary.url = url;
  if (updatedAt) summary.updatedAt = updatedAt;
  if (type !== "stdio") {
    summary.readonlyReason = url !== undefined
      ? "URL 类型的 MCP 服务器由 Claude Code 管理，不能在这里编辑"
      : "条目格式不完整，暂时不能编辑";
  } else if (command === undefined) {
    summary.readonlyReason = "条目缺少 command";
    summary.error = "条目缺少 command";
  }
  if (record.command !== undefined && typeof record.command !== "string") {
    summary.error = "command 必须是字符串";
  }
  return summary;
}

function serverType(record: Record<string, unknown>): McpServerType {
  const type = typeof record.type === "string" ? record.type.toLowerCase() : undefined;
  if (type === "stdio") return "stdio";
  if (type === "sse" || type === "sse-ide") return "sse";
  if (type === "http" || type === "streamable-http") return "http";
  if (type === "ws") return "ws";
  if (type === "sdk") return "sdk";
  if (typeof record.command === "string") return "stdio";
  if (typeof record.url === "string") return "http";
  return "unknown";
}

const COMMAND_ERROR = `command 不能为空，且不能超过 ${MAX_COMMAND_CHARS} 个字符`;

function validateCommand(value: unknown): string {
  if (typeof value !== "string") throw new McpError(400, COMMAND_ERROR);
  const command = value.trim();
  if (!command || command.length > MAX_COMMAND_CHARS || /[\u0000\n\r]/.test(command)) {
    throw new McpError(400, COMMAND_ERROR);
  }
  return command;
}

function validateArgs(value: unknown): string[] {
  if (!Array.isArray(value)) throw new McpError(400, "args 必须是字符串数组");
  if (value.length > MAX_ARGS) throw new McpError(400, `args 不能超过 ${MAX_ARGS} 项`);
  return value.map((item) => {
    if (typeof item !== "string") throw new McpError(400, "args 必须是字符串数组");
    if (item.length > MAX_ARG_CHARS || /[\u0000]/.test(item)) {
      throw new McpError(400, `单个参数不能超过 ${MAX_ARG_CHARS} 个字符，也不能包含空字符`);
    }
    return item;
  });
}

/**
 * env 合并：值等于掩码表示“沿用原值”。页面读取时拿到的是掩码，用户没改动的
 * 密钥因此不会被空值或掩码覆盖。
 */
function mergeEnv(input: unknown, previous: Record<string, string>): Record<string, string> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new McpError(400, "env 必须是键值对象");
  }
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length > MAX_ENV_ENTRIES) {
    throw new McpError(400, `env 不能超过 ${MAX_ENV_ENTRIES} 项`);
  }
  const out: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (!key || key.length > MAX_ENV_KEY_CHARS || !ENV_KEY_RE.test(key)) {
      throw new McpError(400, "env 的键不能包含空白或等号，且不能为空");
    }
    if (typeof value !== "string") throw new McpError(400, "env 的值必须是字符串");
    if (value.length > MAX_ENV_VALUE_CHARS) {
      throw new McpError(400, `单个 env 值不能超过 ${MAX_ENV_VALUE_CHARS} 个字符`);
    }
    if (value === MCP_SECRET_MASK) {
      if (previous[key] === undefined) {
        throw new McpError(400, `env ${key} 是掩码占位符，但原条目没有这个值`);
      }
      out[key] = previous[key];
      continue;
    }
    out[key] = value;
  }
  return out;
}

function projectRecord(
  data: Record<string, unknown>,
  options: McpOptions,
  projectId: string | undefined,
): Record<string, unknown> | undefined {
  const project = options.config.projects.find((item) => item.id === projectId);
  if (!project) return undefined;
  const projects = bodyRecord(data.projects);
  const direct = projects[project.path];
  if (direct !== undefined) return bodyRecord(direct);
  const resolved = projects[path.resolve(project.path)];
  return resolved !== undefined ? bodyRecord(resolved) : undefined;
}

/** 写入 local 域时用哪把项目路径键：已有键优先，否则用项目路径。 */
function projectKeyForWrite(
  raw: string | undefined,
  projectPath: string,
): string {
  if (raw !== undefined) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      const projects = bodyRecord(bodyRecord(parsed).projects);
      if (projects[projectPath] !== undefined) return projectPath;
      const resolved = path.resolve(projectPath);
      if (projects[resolved] !== undefined) return resolved;
    } catch {
      // 交给后续写入报错。
    }
  }
  return path.resolve(projectPath);
}

function updatedAtOf(domain: McpDomain): string | undefined {
  try {
    return fs.statSync(domain.path).mtime.toISOString();
  } catch {
    return undefined;
  }
}

function serverInfo(value: unknown): { name?: string; version?: string } | undefined {
  const record = bodyRecord(value);
  const name = typeof record.name === "string" ? record.name : undefined;
  const version = typeof record.version === "string" ? record.version : undefined;
  if (!name && !version) return undefined;
  return { ...(name ? { name } : {}), ...(version ? { version } : {}) };
}

function bodyRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function stringRecord(value: unknown): Record<string, string> {
  const record = bodyRecord(value);
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(record)) {
    if (typeof item === "string") out[key] = item;
  }
  return out;
}

function expandVars(value: string): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => process.env[name] ?? "");
}

/** 从失败摘要里抹掉条目 env 的真实值，避免连通性测试把密钥回显到页面。 */
function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of [...new Set(secrets)].sort((a, b) => b.length - a.length)) {
    if (!secret) continue;
    out = out.split(secret).join("***");
  }
  return out;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object") {
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  return String(error);
}

function fileExists(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function fileReadable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function isDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function isSymbolicLink(target: string): boolean {
  try {
    return fs.lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
}

function dataFile(dataDir: string): string {
  return path.join(dataDir, STATE_FILE);
}

function loadDisabled(dataDir: string): Set<string> {
  const file = dataFile(dataDir);
  if (!fs.existsSync(file)) return new Set();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    const list = bodyRecord(parsed).disabled;
    if (!Array.isArray(list)) return new Set();
    const out = new Set<string>();
    for (const item of list) {
      if (typeof item !== "string") continue;
      const slash = item.indexOf("/");
      if (slash <= 0 || slash === item.length - 1) continue;
      out.add(item);
    }
    return out;
  } catch {
    // 状态文件损坏时按“全部启用”处理，不拖垮服务。
    return new Set();
  }
}

function saveDisabled(dataDir: string, disabled: ReadonlySet<string>): void {
  fs.mkdirSync(dataDir, { recursive: true });
  const body = JSON.stringify({ disabled: [...disabled].sort() }, null, 2);
  writeFileAtomic(dataFile(dataDir), `${body}\n`, { mode: 0o600 });
}
