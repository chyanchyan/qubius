import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { assertOutboundUrlAllowed, OutboundUrlError, type AddressResolver } from "./outbound-url.js";
import { fetchUpstream, type UpstreamFetch } from "./upstream-fetch.js";
import {
  assignmentCounts,
  pickPoolMember,
  POOL_ASSIGNMENT_TTL_MS,
  poolConversationKey,
  prunePoolAssignments,
  type PoolAssignment,
} from "./local-pool.js";
import { sanitizeToolReferences } from "./local-request.js";

/** 池里一个真实的 local 接口。 */
export interface LocalPoolMember {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
}

/** 一次请求解析出来的池和成员；成员已按请求里的模型过滤。 */
export interface LocalPoolInfo {
  id: string;
  name: string;
  members: LocalPoolMember[];
}

export interface LocalPoolBridgeDeps {
  /** 按 providerId + model 查池子和候选成员；不是 local-pool 或没有成员时返回 undefined。 */
  pool: (providerId: string, model: string) => LocalPoolInfo | undefined;
  /** 按接口统计的进行中会话数；用于避免把子 agent 塞到已满的卡。 */
  activeCounts?: () => ReadonlyMap<string, number>;
  fetch?: UpstreamFetch;
  resolver?: AddressResolver;
  allowPrivate?: boolean;
  /** 上游请求超时（含流式生成整体）；超时后清粘性、冷却成员并返回 504。默认 10 分钟。 */
  upstreamTimeoutMs?: number;
}

/** 请求体上限；与服务器的主请求体限制同量级。 */
const MAX_BODY_BYTES = 32 * 1024 * 1024;
/** 上游失败后的冷却时间；期间新对话/重试会避开这个实例。 */
const FAILURE_COOLDOWN_MS = 30_000;
/** 上游请求默认超时；llama.cpp 卡死时不能一直挂着。 */
const DEFAULT_UPSTREAM_TIMEOUT_MS = 600_000;
/** 只允许 Anthropic Messages 和它的 count_tokens，避免借代理访问上游其它端点。 */
const PATH_PATTERN = /^\/pool\/([^/]+)\/v1\/messages(\/count_tokens)?\/?$/;

class BridgeHttpError extends Error {
  readonly status: number;
  readonly errorType: string;

  constructor(status: number, errorType: string, message: string) {
    super(message);
    this.name = "BridgeHttpError";
    this.status = status;
    this.errorType = errorType;
  }
}

/**
 * 本地模型池 / 直连 local 接口的回环代理。
 *
 * 每个请求按「接口 + 模型 + system + 第一条 user 消息」计算粘性键：
 * 同一对话（主会话或某个子 agent）的所有轮次都落到同一个 local 实例，
 * 因此 prompt cache 不会因为调度而丢失；新的对话优先去空闲实例。
 * 直连 local 接口也走这里，统一做 tool_reference 清理和内部 token 鉴权。
 *
 * 代理只监听回环地址，并额外要求一个每次启动随机生成的内部 token；
 * SDK 的 x-api-key 就是它，代理转发时会换成成员自己的 key。
 */
export class LocalPoolBridge {
  private readonly deps: LocalPoolBridgeDeps;
  private readonly server: Server;
  private readonly token = randomBytes(24).toString("hex");
  private readonly assignments = new Map<string, PoolAssignment>();
  private readonly inflight = new Map<string, number>();
  /** 最近失败过的实例；冷却期内不再分配新对话。 */
  private readonly cooling = new Map<string, number>();
  /** 按对话键累计的连续失败次数；到上限后改成 4xx，避免 SDK 对 5xx 无限重试。 */
  private readonly failures = new Map<string, { count: number; lastAt: number }>();
  private port: number | undefined;

  constructor(deps: LocalPoolBridgeDeps) {
    this.deps = deps;
    this.server = createServer((req, res) => {
      void this.handle(req, res);
    });
  }

  async start(): Promise<void> {
    if (this.port !== undefined) return;
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        this.server.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        this.server.off("error", onError);
        resolve();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(0, "127.0.0.1");
    });
    this.port = (this.server.address() as AddressInfo).port;
  }

  /** 给 Claude Agent SDK 用的 ANTHROPIC_BASE_URL。 */
  baseUrl(providerId: string): string {
    if (this.port === undefined) {
      throw new Error("本地模型池代理未就绪，请查看服务日志或重启 qubius");
    }
    return `http://127.0.0.1:${this.port}/pool/${encodeURIComponent(providerId)}`;
  }

  /** SDK 的 x-api-key；只有本进程知道，避免同机其它进程借代理访问上游。 */
  authToken(): string {
    return this.token;
  }

  async close(): Promise<void> {
    if (this.port === undefined) return;
    this.port = undefined;
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections?.();
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (!isLoopback(req.socket.remoteAddress)) {
        sendError(res, 403, "permission_error", "只允许本机访问");
        return;
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const match = PATH_PATTERN.exec(url.pathname);
      if (!match) {
        sendError(res, 404, "not_found_error", "未知的本地模型池路径");
        return;
      }
      if (req.method !== "POST") {
        sendError(res, 405, "invalid_request_error", "只支持 POST");
        return;
      }
      if (!apiKeyMatches(requestKey(req), this.token)) {
        sendError(res, 401, "authentication_error", "API key 无效");
        return;
      }
      let providerId: string;
      try {
        providerId = decodeURIComponent(match[1] ?? "");
      } catch {
        throw new BridgeHttpError(400, "invalid_request_error", "provider 段的百分号转义不合法");
      }
      const rest = match[2] ? `/v1/messages${match[2]}` : "/v1/messages";
      const isCountTokens = Boolean(match[2]);
      const raw = await readBody(req);
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      } catch {
        throw new BridgeHttpError(400, "invalid_request_error", "请求体不是 JSON");
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new BridgeHttpError(400, "invalid_request_error", "请求体必须是对象");
      }
      const model = typeof body.model === "string" ? body.model.trim() : "";
      if (!model) throw new BridgeHttpError(400, "invalid_request_error", "缺少模型名");
      const pool = this.deps.pool(providerId, model);
      if (!pool || pool.members.length === 0) {
        throw new BridgeHttpError(
          404,
          "not_found_error",
          `本地模型接口不可用：请确认模型 ${model} 在配置里，且至少有一套 local 接口支持它`,
        );
      }

      // 同一对话的 system + 第一条 user 消息是稳定的；工具结果追加在后面不影响。
      // 用原始请求体算键：每轮请求都在清理前计算，同一对话的键保持稳定。
      const now = Date.now();
      prunePoolAssignments(this.assignments, now);
      this.pruneFailures(now);
      const key = poolConversationKey(providerId, model, body.system, body.messages);
      let member = this.assignedMember(pool, key, now);
      if (!member) {
        const active = this.deps.activeCounts?.() ?? new Map<string, number>();
        member = pickPoolMember(
          this.healthyMembers(pool, now),
          assignmentCounts(this.assignments),
          active,
          this.inflight,
        );
        if (!member) throw new BridgeHttpError(503, "overloaded_error", "本地模型池没有可用实例");
        // count_tokens 不占 KV 槽位，别让它创建/污染对话分配。
        if (!isCountTokens) {
          this.assignments.set(key, { memberId: member.id, lastSeen: now });
        }
      }

      // Qwen4 的 llama.cpp 模板不认识 Anthropic 的 tool_reference，
      // 转发前换成文本，避免上游 500 后被 SDK 无限重试。
      sanitizeToolReferences(body);
      const bodyText = JSON.stringify(body);
      // 允许池里每张卡各失败一次再回退一轮；之后连续失败改成 4xx 停止重试。
      const failureLimit = Math.max(3, pool.members.length + 2);
      await this.forward(req, res, member, rest, url.search, bodyText, key, failureLimit);
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof BridgeHttpError) {
        sendError(res, error.status, error.errorType, error.message);
      } else if (error instanceof OutboundUrlError) {
        sendError(res, 400, "invalid_request_error", error.message);
      } else {
        sendError(res, 500, "api_error", error instanceof Error ? error.message : "本地模型池代理内部错误");
      }
    }
  }

  private healthyMembers(pool: LocalPoolInfo, now: number): LocalPoolMember[] {
    const healthy = pool.members.filter((item) => (this.cooling.get(item.id) ?? 0) <= now);
    // 全部都在冷却时仍然要尝试，避免池整体不可用。
    return healthy.length > 0 ? healthy : pool.members;
  }

  private assignedMember(pool: LocalPoolInfo, key: string, now: number): LocalPoolMember | undefined {
    const assignment = this.assignments.get(key);
    if (!assignment) return undefined;
    const member = pool.members.find((item) => item.id === assignment.memberId);
    if (!member) return undefined;
    if ((this.cooling.get(member.id) ?? 0) > now) return undefined;
    assignment.lastSeen = now;
    return member;
  }

  /** 清理长时间不再变化的失败计数。 */
  private pruneFailures(now: number): void {
    for (const [key, entry] of this.failures) {
      if (now - entry.lastAt > POOL_ASSIGNMENT_TTL_MS) this.failures.delete(key);
    }
  }

  /**
   * 记录一次连续失败，返回是否到达上限。
   * 到达上限时删除计数：用户手动重发可以得到一轮新的尝试预算，而不是永久 4xx。
   */
  private recordFailure(key: string, limit: number, now: number): boolean {
    const entry = this.failures.get(key) ?? { count: 0, lastAt: now };
    entry.count += 1;
    entry.lastAt = now;
    if (entry.count >= limit) {
      this.failures.delete(key);
      return true;
    }
    this.failures.set(key, entry);
    return false;
  }

  private async forward(
    req: IncomingMessage,
    res: ServerResponse,
    member: LocalPoolMember,
    rest: string,
    search: string,
    bodyText: string,
    key: string,
    failureLimit: number,
  ): Promise<void> {
    const upstreamUrl = `${member.baseUrl.replace(/\/$/, "")}${rest}${search}`;
    // local 接口允许回环/私网；链路本地和云元数据仍然拒绝。
    await assertOutboundUrlAllowed(upstreamUrl, {
      allowPrivate: this.deps.allowPrivate ?? true,
      resolver: this.deps.resolver,
    });

    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      const lower = name.toLowerCase();
      if (lower === "host" || lower === "content-length" || lower === "accept-encoding"
        || lower === "connection" || lower === "transfer-encoding" || lower === "expect") {
        continue;
      }
      if (lower === "x-api-key" || lower === "authorization") continue;
      headers[lower] = Array.isArray(value) ? value.join(", ") : value;
    }
    headers["content-type"] = "application/json";
    headers["accept-encoding"] = "identity";
    const apiKey = member.apiKey.trim();
    if (apiKey) {
      headers["x-api-key"] = apiKey;
      headers["authorization"] = `Bearer ${apiKey}`;
    }

    this.inflight.set(member.id, (this.inflight.get(member.id) ?? 0) + 1);
    const controller = new AbortController();
    let clientAborted = false;
    const onClose = (): void => {
      if (res.writableEnded) return;
      clientAborted = true;
      controller.abort();
    };
    const onError = (): void => {
      clientAborted = true;
      controller.abort();
    };
    res.once("close", onClose);
    res.once("error", onError);
    // 上游超时单独计时：和客户端断开的 abort 共用 controller，但用标志区分，
    // 超时要清粘性、冷却成员并回 504；客户端断开则静默返回。
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.deps.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS);
    try {
      const doFetch = this.deps.fetch ?? fetchUpstream;
      let upstream: Response;
      try {
        upstream = await doFetch(upstreamUrl, {
          method: "POST",
          headers,
          body: bodyText,
          redirect: "manual",
          signal: controller.signal,
        });
      } catch {
        if (clientAborted) return;
        // 超时 / 实例不可达：清掉粘性并冷却，下一次重试换实例。
        this.assignments.delete(key);
        this.cooling.set(member.id, Date.now() + FAILURE_COOLDOWN_MS);
        const exhausted = this.recordFailure(key, failureLimit, Date.now());
        if (exhausted) {
          throw new BridgeHttpError(
            400,
            "invalid_request_error",
            `本地模型实例「${member.name}」连续失败 ${failureLimit} 次，已停止自动重试；请检查实例日志后重新发送`,
          );
        }
        if (timedOut) {
          throw new BridgeHttpError(
            504,
            "api_error",
            `本地模型实例「${member.name}」响应超时，已将其暂时冷却`,
          );
        }
        throw new BridgeHttpError(
          502,
          "api_error",
          `无法连接本地模型实例「${member.name}」，请检查实例状态`,
        );
      }

      // 上游 5xx：清掉粘性并冷却，让 SDK 重试时换一个健康实例。
      // 连续失败到上限后改成 4xx，避免 SDK 对 5xx 无限重试把会话挂死。
      if (upstream.status >= 500) {
        this.assignments.delete(key);
        this.cooling.set(member.id, Date.now() + FAILURE_COOLDOWN_MS);
        if (this.recordFailure(key, failureLimit, Date.now())) {
          if (upstream.body) await upstream.body.cancel().catch(() => undefined);
          throw new BridgeHttpError(
            400,
            "invalid_request_error",
            `本地模型实例「${member.name}」连续失败 ${failureLimit} 次，已停止自动重试；请检查实例日志后重新发送`,
          );
        }
      } else {
        this.cooling.delete(member.id);
        this.failures.delete(key);
      }

      const responseHeaders: Record<string, string> = {};
      upstream.headers.forEach((value, name) => {
        const lower = name.toLowerCase();
        if (lower === "content-encoding" || lower === "content-length" || lower === "transfer-encoding"
          || lower === "connection" || lower === "keep-alive") {
          return;
        }
        responseHeaders[lower] = value;
      });
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(upstream.status, responseHeaders);
      if (!upstream.body) {
        res.end();
        return;
      }
      const reader = upstream.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!(await writeChunk(res, Buffer.from(value)))) {
            await reader.cancel().catch(() => undefined);
            return;
          }
        }
      } catch {
        // 流中途失败：客户端断开就不动粘性；上游超时或异常则冷却并明确中断连接，
        // 不能用 res.end() 伪装成正常结束（截断的响应会被当成完整结果）。
        if (clientAborted) return;
        this.assignments.delete(key);
        this.cooling.set(member.id, Date.now() + FAILURE_COOLDOWN_MS);
        this.recordFailure(key, failureLimit, Date.now());
        if (!res.destroyed) res.destroy();
        return;
      } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
      res.end();
    } finally {
      clearTimeout(timer);
      res.off("close", onClose);
      res.off("error", onError);
      const next = (this.inflight.get(member.id) ?? 1) - 1;
      if (next <= 0) this.inflight.delete(member.id);
      else this.inflight.set(member.id, next);
    }
  }
}

function isLoopback(address: string | undefined): boolean {
  if (!address) return false;
  const value = address.replace(/^::ffff:/i, "");
  return value === "::1" || value === "127.0.0.1" || value.startsWith("127.");
}

function requestKey(req: IncomingMessage): string {
  const direct = req.headers["x-api-key"];
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const authorization = req.headers.authorization;
  if (typeof authorization === "string") {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    if (match?.[1]) return match[1].trim();
  }
  return "";
}

/** 常量时间比较，避免按字节提前返回把 token 前缀泄漏给同机进程。 */
function apiKeyMatches(actual: string, expected: string): boolean {
  if (actual.length !== expected.length) return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** 把一块数据写给客户端；客户端断开时返回 false，而不是永远等 drain。 */
function writeChunk(res: ServerResponse, chunk: Buffer): Promise<boolean> {
  if (res.destroyed || res.writableEnded) return Promise.resolve(false);
  try {
    if (res.write(chunk)) return Promise.resolve(true);
  } catch {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    const cleanup = (ok: boolean): void => {
      res.off("drain", onDrain);
      res.off("close", onClose);
      res.off("error", onError);
      resolve(ok);
    };
    const onDrain = (): void => cleanup(true);
    const onClose = (): void => cleanup(false);
    const onError = (): void => cleanup(false);
    res.once("drain", onDrain);
    res.once("close", onClose);
    res.once("error", onError);
  });
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_BODY_BYTES) {
      throw new BridgeHttpError(413, "invalid_request_error", "请求体过大");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function sendError(
  res: ServerResponse,
  status: number,
  type: string,
  message: string,
): void {
  if (res.destroyed || res.writableEnded) return;
  const body = JSON.stringify({ type: "error", error: { type, message } });
  try {
    res.writeHead(status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
    });
    res.end(body);
  } catch {
    res.destroy();
  }
}
