import { PostgresSink, testPostgresConnection } from "./postgres.js";
import {
  clipText,
  dsnEquivalent,
  dsnTarget,
  mergeMaskedDsn,
  readPostgresUrl,
  redactSecrets,
  sanitizeDetail,
  stripNul,
  toCount,
} from "./sanitize.js";
import type {
  AnalyticsEvent,
  AnalyticsRecorder,
  AnalyticsServiceLike,
  AnalyticsState,
  AnalyticsStatus,
  PostgresTestResult,
} from "./types.js";

/**
 * 构造参数。
 *
 * `sinkFactory` 只用于测试：注入假 sink 可以验证队列、状态机和错误分类，
 * 生产环境由 service 自行创建 PostgreSQL 连接池。
 */
export interface AnalyticsServiceOptions {
  /** primary / secondary，写入每条事件的 instance 列。 */
  instance: string;
  /** 机器标识，写入每条事件的 machine 列；与 instance 是两个正交维度。 */
  machineId: string;
  /** 初始 PostgreSQL DSN；缺省时服务处于 disabled。 */
  url?: string;
  /** 需要从错误信息/日志里脱敏的密钥（provider API key + DSN）。 */
  secrets?: () => readonly string[];
  /** 日志输出；缺省用 console.warn。 */
  log?: (message: string) => void;
  /** 测试注入的 sink 工厂。 */
  sinkFactory?: (url: string, secrets: () => readonly string[]) => AnalyticsSinkLike;
}

/** service 只需要 sink 的三个能力；单独定义避免循环依赖。 */
export interface AnalyticsSinkLike {
  write(events: AnalyticsEvent[]): Promise<void>;
  probe(): Promise<void>;
  close(): Promise<void>;
}

interface InitializableSink {
  init(): Promise<void>;
}

function hasInit(sink: AnalyticsSinkLike): sink is AnalyticsSinkLike & InitializableSink {
  return typeof (sink as Partial<InitializableSink>).init === "function";
}

/** 未配置分析库时使用的 no-op 记录器。 */
export const nullRecorder: AnalyticsRecorder = {
  record() {
    // 未配置 PostgreSQL 时不记录任何事件。
  },
};

const DEFAULT_MAX_QUEUE = 10_000;
const DEFAULT_BATCH_SIZE = 500;
const DEFAULT_FLUSH_INTERVAL_MS = 1000;
const DEFAULT_PROBE_INTERVAL_MS = 30_000;
const PROBE_SKIP_AFTER_FLUSH_MS = 30_000;
const PERMISSION_BACKOFF_MS = 60_000;
const BACKOFF_STEPS_MS = [1000, 2000, 5000, 15_000, 30_000] as const;
const MAX_ERROR_CHARS = 200;
const MAX_TEXT_CHARS = 512;
const MAX_DETAIL_CHARS = 32_768;
const OVERFLOW_WARN_INTERVAL_MS = 30_000;

type FailureKind = "retryable" | "data" | "permission";

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/**
 * 按 SQLSTATE 分类：
 * - 22xxx：数据错误，拆单条写入并丢弃坏记录；
 * - 42xxx：权限/表结构错误，长时间退避；
 * - 其它（含 08xxx、57P01、无 SQLSTATE 的网络/超时）：可重试。
 */
function classifyError(error: unknown): FailureKind {
  const code = errorCode(error);
  if (code?.startsWith("22")) return "data";
  if (code?.startsWith("42")) return "permission";
  return "retryable";
}

/** 递归脱敏 detail 中的字符串，保留结构；深度上限与 sanitizeDetail 一致。 */
function redactDeep(
  value: unknown,
  secrets: readonly string[],
  depth = 0,
): unknown {
  if (depth > 8) return undefined;
  if (typeof value === "string") return redactSecrets(value, secrets);
  if (Array.isArray(value)) {
    return value.map((item) => redactDeep(item, secrets, depth + 1));
  }
  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      result[key] = redactDeep(item, secrets, depth + 1);
    }
    return result;
  }
  return value;
}

function timeoutRace(promise: Promise<void>, timeoutMs?: number): Promise<void> {
  if (timeoutMs === undefined || timeoutMs <= 0) return promise;
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    promise
      .catch(() => {
        // 超时返回后仍在后台完成；错误不再向外抛。
      })
      .finally(() => {
        clearTimeout(timer);
        resolve();
      });
  });
}

/** 对任意 promise 加整体超时；超时抛错，供 testConnection 转成失败结果。 */
async function withDeadline<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  if (timeoutMs <= 0) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("连接测试超时")), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 会话分析服务：有界队列 + 批量写入 + 重试/丢弃 + 状态机 + 热切换。
 *
 * `record()` 在对话热路径上，同步且绝不抛异常；所有写入、重连和探活都在
 * 后台串行执行。sink 的异步回调都带 generation，热切换后旧连接的结果不会
 * 覆盖新状态。
 */
export class AnalyticsService implements AnalyticsServiceLike {
  private readonly instance: string;
  private readonly machineId: string;
  private readonly sinkFactory: (
    url: string,
    secrets: () => readonly string[],
  ) => AnalyticsSinkLike;
  /** 只在测试注入时存在；testConnection 也用它避免连真实库。 */
  private readonly customSinkFactory?: (
    url: string,
    secrets: () => readonly string[],
  ) => AnalyticsSinkLike;
  private readonly secretsProvider: () => readonly string[];
  private readonly log: (message: string) => void;

  private url?: string;
  private sink?: AnalyticsSinkLike;
  private sinkReady = false;
  private connecting = false;
  private generation = 0;

  private queue: AnalyticsEvent[] = [];
  private dropped = 0;
  private written = 0;
  private lastWriteAt?: string;
  private lastProbeAt?: string;
  private lastFlushAt = 0;
  private lastFlushDropped = false;

  /** 阻断性的写入错误；只有后续写入成功或用户重新配置/测试成功才清除。 */
  private writeError?: string;
  /** 探活错误；探活成功清除，但不影响 writeError。 */
  private probeError?: string;
  /** 建表/初始化错误。 */
  private initError?: string;
  /** 22xxx 坏记录被丢弃时的提示，不阻断状态。 */
  private dataError?: string;

  private retryIndex = 0;
  private nextAttemptAt = 0;
  private lastOverflowWarnAt = 0;

  private flushChain: Promise<void> = Promise.resolve();
  private lifecycleChain: Promise<void> = Promise.resolve();
  private closePromise?: Promise<void>;
  private closed = false;

  private readonly flushTimer: ReturnType<typeof setInterval>;
  private readonly probeTimer: ReturnType<typeof setInterval>;

  constructor(options: AnalyticsServiceOptions) {
    this.instance = stripNul(options.instance);
    this.machineId = stripNul(options.machineId);
    this.secretsProvider = options.secrets ?? (() => []);
    this.log = options.log ?? ((message) => console.warn(message));
    this.customSinkFactory = options.sinkFactory;
    this.sinkFactory =
      options.sinkFactory ??
      ((url, secrets) => new PostgresSink(url, secrets));

    const resolved = this.resolveUrl(options.url);
    if (resolved.error) {
      this.initError = resolved.error;
    } else if (resolved.url) {
      this.url = resolved.url;
      const sink = this.createSink(resolved.url);
      if (sink) {
        this.sink = sink;
        this.sinkReady = !hasInit(sink);
        this.connecting = hasInit(sink);
        if (hasInit(sink)) {
          void this.prepareSink(this.generation);
        }
      }
    }

    this.flushTimer = setInterval(() => {
      if (!this.closed) void this.enqueueFlush().catch(() => {});
    }, DEFAULT_FLUSH_INTERVAL_MS);
    this.flushTimer.unref?.();

    this.probeTimer = setInterval(() => {
      if (!this.closed) void this.runProbe().catch(() => {});
    }, DEFAULT_PROBE_INTERVAL_MS);
    this.probeTimer.unref?.();
  }

  get status(): AnalyticsStatus {
    return {
      state: this.computeState(),
      configured: Boolean(this.url),
      target: this.url ? dsnTarget(this.url) : undefined,
      queued: this.queue.length,
      dropped: this.dropped,
      written: this.written,
      lastWriteAt: this.lastWriteAt,
      lastProbeAt: this.lastProbeAt,
      lastError: this.writeError ?? this.probeError ?? this.initError ?? this.dataError,
    };
  }

  /** 同步入队；任何异常都在内部吞掉，调用方在对话热路径上。 */
  record(event: AnalyticsEvent): void {
    try {
      if (this.closed || !this.url) return;
      const clean = this.cleanEvent(event);
      if (!clean) {
        this.dropped++;
        return;
      }
      this.queue.push(clean);
      if (this.queue.length > DEFAULT_MAX_QUEUE) {
        const overflow = this.queue.length - DEFAULT_MAX_QUEUE;
        this.queue.splice(0, overflow);
        this.dropped += overflow;
        this.warnOverflow();
      }
    } catch {
      // record 绝不向调用方抛异常。
    }
  }

  /** 串行化热切换：先排空旧队列、关闭旧 sink，再创建新连接。 */
  async reconfigure(url: string | undefined): Promise<void> {
    const next = this.lifecycleChain.then(() => {
      // close 之后不得再新建连接池；在链内检查以覆盖排队期间的 close。
      if (this.closed) return;
      return this.doReconfigure(url);
    });
    this.lifecycleChain = next.catch(() => {});
    await next.catch(() => {});
  }

  /** 手动 flush；并发调用串行化，超时只影响本次等待，队列不会丢。 */
  async flush(timeoutMs?: number): Promise<void> {
    if (this.closed) return;
    const run = this.enqueueFlush().catch(() => {});
    await timeoutRace(run, timeoutMs);
  }

  /** 停止定时器、排空队列并关闭连接池；可重复调用。 */
  async close(timeoutMs = 5000): Promise<void> {
    this.closed = true;
    if (!this.closePromise) this.closePromise = this.doClose();
    await timeoutRace(this.closePromise, timeoutMs);
  }

  async testConnection(url?: string, restoreFrom?: string): Promise<PostgresTestResult> {
    let requested: string | undefined;
    try {
      requested = readPostgresUrl(url);
    } catch (error) {
      return { ok: false, detail: this.formatError(error) };
    }

    // 设置页输入框回填的是脱敏连接串：密码段为 *** 时先还原旧密码，直接拿
    // 占位符测连接会误报认证失败。还原来源默认当前活动连接；HTTP 层会传入
    // 已保存的设置，与页面展示的脱敏串同源（保存后 reconfigure 失败等情况下
    // 活动连接可能与已保存设置不一致）。
    const previous = restoreFrom ?? this.url;
    const candidate = requested === undefined
      ? this.url
      : mergeMaskedDsn(requested, previous);
    if (!candidate) {
      return { ok: false, detail: "尚未配置 PostgreSQL 连接串" };
    }

    // 只有测试当前活动 DSN 时，成功才恢复当前连接的状态；测试别的候选
    // 不能被当成活动连接恢复，否则会出现假绿。用连接语义比较而非字符串
    // 全等：maskDsn 会丢弃 fragment 并规范化 URL，同一条连接的文本可能不同。
    const testingActive = dsnEquivalent(candidate, this.url);

    const result = await this.runConnectionTest(candidate);
    if (result.ok && testingActive) {
      this.writeError = undefined;
      this.probeError = undefined;
      this.initError = undefined;
    }
    return result;
  }

  private async runConnectionTest(candidate: string): Promise<PostgresTestResult> {
    const target = dsnTarget(candidate);

    // 测试注入的 sinkFactory 同时充当连接测试器，避免单测依赖真实 PG。
    if (this.customSinkFactory) {
      let sink: AnalyticsSinkLike | undefined;
      try {
        sink = this.customSinkFactory(candidate, () => this.allSecrets());
        await withDeadline(sink.probe(), 3000);
        return { ok: true, detail: "连接成功", target };
      } catch (error) {
        // 候选 DSN 可能包含密码，一并纳入脱敏。
        return { ok: false, detail: this.formatError(error, [candidate]), target };
      } finally {
        try {
          await sink?.close();
        } catch {
          // 测试连接关闭失败不影响结果。
        }
      }
    }

    try {
      // 探活内部已有 3s 连接超时，这里再对整体（连接 + 查询）兜一层。
      return await withDeadline(testPostgresConnection(candidate), 3000);
    } catch (error) {
      return { ok: false, detail: this.formatError(error, [candidate]), target };
    }
  }

  private resolveUrl(input: string | undefined): { url?: string; error?: string } {
    try {
      return { url: readPostgresUrl(input) };
    } catch (error) {
      return { error: this.formatError(error) };
    }
  }

  private createSink(url: string): AnalyticsSinkLike | undefined {
    try {
      return this.sinkFactory(url, () => this.allSecrets());
    } catch (error) {
      this.initError = this.formatError(error);
      return undefined;
    }
  }

  private async doReconfigure(input: string | undefined): Promise<void> {
    if (this.closed) return;
    const resolved = this.resolveUrl(input);

    // 让正在进行的 flush 结束，并用旧 sink 排空旧队列。
    await this.enqueueFlush().catch(() => {});
    if (this.closed) return;

    const oldSink = this.sink;
    this.sink = undefined;
    this.sinkReady = false;
    // 自增 generation：旧 sink 的异步回调（init/probe/write）不再生效。
    this.generation++;
    const gen = this.generation;

    if (oldSink) {
      try {
        await oldSink.close();
      } catch {
        // 旧连接关闭失败不影响新配置。
      }
    }

    this.writeError = undefined;
    this.probeError = undefined;
    this.initError = undefined;
    this.dataError = undefined;
    this.retryIndex = 0;
    this.nextAttemptAt = 0;
    this.lastFlushDropped = false;

    if (resolved.error) {
      this.url = undefined;
      this.connecting = false;
      this.initError = resolved.error;
      return;
    }
    if (!resolved.url) {
      this.url = undefined;
      this.connecting = false;
      return;
    }

    this.url = resolved.url;
    const sink = this.createSink(resolved.url);
    if (!sink) {
      this.connecting = false;
      return;
    }
    // 创建连接池期间 close 可能已完成：关闭刚建好的 Pool，避免泄漏。
    if (this.closed) {
      this.url = undefined;
      this.connecting = false;
      try {
        await sink.close();
      } catch {
        // 关闭失败不影响结果。
      }
      return;
    }
    this.sink = sink;
    this.connecting = hasInit(sink);
    if (hasInit(sink)) {
      void this.prepareSink(gen);
    }
  }

  private async doClose(): Promise<void> {
    clearInterval(this.flushTimer);
    clearInterval(this.probeTimer);
    // 关闭路径强制忽略退避窗口，尽量把队列尾部写出去，避免静默丢失。
    await this.enqueueFlush(true).catch(() => {});
    this.generation++;
    const sink = this.sink;
    this.sink = undefined;
    this.sinkReady = false;
    this.url = undefined;
    this.connecting = false;
    if (sink) {
      try {
        await sink.close();
      } catch {
        // 关闭失败不再向上抛。
      }
    }
  }

  private enqueueFlush(force = false): Promise<void> {
    const run = this.flushChain.then(() => this.drain(force));
    this.flushChain = run.catch(() => {});
    return run;
  }

  private async prepareSink(gen: number): Promise<void> {
    const sink = this.sink;
    if (!sink || gen !== this.generation) return;
    if (!hasInit(sink)) {
      this.connecting = false;
      return;
    }

    try {
      await sink.init();
      if (gen !== this.generation) return;
      this.sinkReady = true;
      // 建表成功同样意味着此前的表缺失/探活错误已恢复。
      this.initError = undefined;
      this.probeError = undefined;
    } catch (error) {
      if (gen !== this.generation) return;
      this.initError = this.formatError(error);
      this.applyBackoff(error);
      this.connecting = false;
      return;
    }

    if (gen !== this.generation) return;
    this.connecting = false;
    void this.enqueueFlush().catch(() => {});
  }

  private async drain(force = false): Promise<void> {
    if (!this.url || !this.sink) return;
    const gen = this.generation;
    const sink = this.sink;
    const droppedBefore = this.dropped;
    let attempted = false;

    try {
      if (hasInit(sink) && !this.sinkReady) {
        // 正在异步建连时不要在这里重复等待 init；prepareSink 成功后会主动
        // enqueueFlush，避免 reconfigure/flush 互相卡住。close 时的强制
        // flush 会自己走一遍 init，保证尾部事件尽量写出去。
        if (this.connecting && !force) return;
        if (!force && Date.now() < this.nextAttemptAt) return;
        attempted = true;
        try {
          await sink.init();
          if (gen !== this.generation) return;
          this.sinkReady = true;
          this.initError = undefined;
          this.probeError = undefined;
        } catch (error) {
          if (gen !== this.generation) return;
          this.initError = this.formatError(error);
          this.applyBackoff(error);
          return;
        }
      }

      while (this.queue.length > 0) {
        if (gen !== this.generation) return;
        if (!force && Date.now() < this.nextAttemptAt) break;

        const batch = this.queue.slice(0, DEFAULT_BATCH_SIZE);
        this.queue.splice(0, batch.length);
        attempted = true;

        try {
          await sink.write(batch);
          if (gen !== this.generation) return;
          this.written += batch.length;
          this.lastWriteAt = new Date().toISOString();
          // 写入成功即恢复：同时清掉写入错误和探活错误。
          this.writeError = undefined;
          this.probeError = undefined;
          this.initError = undefined;
          this.retryIndex = 0;
          this.nextAttemptAt = 0;
        } catch (error) {
          if (gen !== this.generation) return;
          const kind = classifyError(error);

          if (kind === "data") {
            const remaining = await this.isolateBatch(batch, sink, gen);
            if (gen !== this.generation) return;
            if (remaining.length > 0) {
              this.queue.unshift(...remaining);
              break;
            }
            continue;
          }

          this.queue.unshift(...batch);
          this.writeError = this.formatError(error);
          this.applyBackoff(error, kind);
          break;
        }
      }
    } finally {
      // 只有真正尝试过初始化/写入才刷新时间戳；空跑 drain 不能阻止周期探活。
      if (attempted) {
        this.lastFlushAt = Date.now();
        this.lastFlushDropped = this.dropped > droppedBefore;
        if (!this.lastFlushDropped) this.dataError = undefined;
      }
    }
  }

  /**
   * 22xxx：整批拆成单条逐条写，坏记录丢弃并记录 lastError。
   * 返回需要重新入队的剩余事件（遇到可重试错误时）。
   */
  private async isolateBatch(
    batch: AnalyticsEvent[],
    sink: AnalyticsSinkLike,
    gen: number,
  ): Promise<AnalyticsEvent[]> {
    for (let i = 0; i < batch.length; i++) {
      const event = batch[i];
      try {
        await sink.write([event]);
        if (gen !== this.generation) return [];
        this.written++;
        this.lastWriteAt = new Date().toISOString();
        this.writeError = undefined;
        this.probeError = undefined;
        this.retryIndex = 0;
        this.nextAttemptAt = 0;
      } catch (error) {
        if (gen !== this.generation) return [];
        const kind = classifyError(error);
        if (kind === "data") {
          this.dropped++;
          this.dataError = this.formatError(error);
          continue;
        }
        this.writeError = this.formatError(error);
        this.applyBackoff(error, kind);
        return batch.slice(i);
      }
    }
    return [];
  }

  private async runProbe(force = false): Promise<void> {
    if (!this.url || !this.sink || this.closed || this.connecting) return;
    if (!force) {
      if (this.lastFlushAt && Date.now() - this.lastFlushAt < PROBE_SKIP_AFTER_FLUSH_MS) {
        return;
      }
    }

    const gen = this.generation;
    const sink = this.sink;
    try {
      await sink.probe();
      if (gen !== this.generation) return;
      this.lastProbeAt = new Date().toISOString();
      this.sinkReady = true;
      // 探活成功只清除探活/建表错误，绝不能清除写入错误。
      this.probeError = undefined;
      this.initError = undefined;
    } catch (error) {
      if (gen !== this.generation) return;
      this.probeError = this.formatError(error);
      // 表不存在时只标记需要重新初始化，由下一轮 init 建表（探活本身不做 DDL）。
      if (errorCode(error) === "QUBIUS_TABLE_MISSING") {
        this.sinkReady = false;
        this.nextAttemptAt = 0;
      }
    }
  }

  private cleanEvent(event: AnalyticsEvent): AnalyticsEvent | undefined {
    if (!event || typeof event !== "object") return undefined;
    const secrets = this.allSecrets();
    // 顶层文本列统一脱敏 + 去 NUL + 512 字符截断（eventId 也纳入脱敏）。
    const clean = (value: unknown): string | undefined => {
      if (typeof value !== "string") return undefined;
      return clipText(redactSecrets(stripNul(value), secrets), MAX_TEXT_CHARS).text;
    };

    const eventId = clean(event.eventId);
    const eventType = clean(event.eventType);
    const sessionId = clean(event.sessionId);
    if (!eventId || !eventType || !sessionId) return undefined;

    const parsedCreatedAt =
      typeof event.createdAt === "string" ? Date.parse(stripNul(event.createdAt)) : NaN;
    const createdAt = Number.isFinite(parsedCreatedAt)
      ? new Date(parsedCreatedAt).toISOString()
      : new Date().toISOString();

    let detail: Record<string, unknown> | undefined;
    if (event.detail !== undefined) {
      // 先脱敏再截断：避免密钥跨过截断边界留下未脱敏前缀。
      const redacted = redactDeep(event.detail, secrets);
      const sanitized = sanitizeDetail(redacted, MAX_DETAIL_CHARS);
      if (sanitized !== undefined && sanitized !== null && typeof sanitized === "object") {
        detail = sanitized as Record<string, unknown>;
      }
    }

    return {
      eventId,
      createdAt,
      instance: redactSecrets(stripNul(this.instance), secrets),
      machine: redactSecrets(stripNul(this.machineId), secrets),
      eventType: eventType as AnalyticsEvent["eventType"],
      sessionId,
      projectId: clean(event.projectId),
      turnId: clean(event.turnId),
      subagentId: clean(event.subagentId),
      workflow: clean(event.workflow),
      providerId: clean(event.providerId),
      providerName: clean(event.providerName),
      model: clean(event.model),
      effort: clean(event.effort),
      role: clean(event.role),
      status: clean(event.status) as AnalyticsEvent["status"],
      toolName: clean(event.toolName),
      inputTokens: toCount(event.inputTokens),
      outputTokens: toCount(event.outputTokens),
      cacheReadTokens: toCount(event.cacheReadTokens),
      cacheWriteTokens: toCount(event.cacheWriteTokens),
      durationMs: toCount(event.durationMs),
      ttftMs: toCount(event.ttftMs),
      promptChars: toCount(event.promptChars),
      detail,
    };
  }

  private computeState(): AnalyticsState {
    if (!this.url) return "disabled";
    if (this.connecting) return "connecting";
    if (this.writeError || this.probeError || this.initError) return "error";
    if (this.queue.length > DEFAULT_BATCH_SIZE || this.lastFlushDropped) return "degraded";
    return "ok";
  }

  private allSecrets(): readonly string[] {
    try {
      return [...this.secretsProvider(), this.url ?? ""];
    } catch {
      return this.url ? [this.url] : [];
    }
  }

  private formatError(error: unknown, extraSecrets: readonly string[] = []): string {
    const code = errorCode(error);
    const message = errorText(error);
    const combined = code && !message.includes(code) ? `${code}: ${message}` : message;
    const redacted = redactSecrets(combined, [...this.allSecrets(), ...extraSecrets]);
    return clipText(redacted, MAX_ERROR_CHARS).text || "未知错误";
  }

  private applyBackoff(error: unknown, kind: FailureKind = classifyError(error)): void {
    if (kind === "permission") {
      this.nextAttemptAt = Date.now() + PERMISSION_BACKOFF_MS;
      return;
    }
    const index = Math.min(this.retryIndex, BACKOFF_STEPS_MS.length - 1);
    this.nextAttemptAt = Date.now() + BACKOFF_STEPS_MS[index];
    this.retryIndex = Math.min(this.retryIndex + 1, BACKOFF_STEPS_MS.length - 1);
  }

  private warnOverflow(): void {
    const now = Date.now();
    if (now - this.lastOverflowWarnAt < OVERFLOW_WARN_INTERVAL_MS) return;
    this.lastOverflowWarnAt = now;
    try {
      this.log(`分析事件队列已满（上限 ${DEFAULT_MAX_QUEUE}），丢弃最旧的事件`);
    } catch {
      // 日志失败不影响记录。
    }
  }
}
