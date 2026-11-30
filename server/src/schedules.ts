import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertValidTimeZone, nextCronTime, parseCron } from "./cron.js";
import { isEffort, type Effort } from "./types.js";

/** 最短 5 分钟，最长 7 天。旧的固定间隔日程仍然使用这两个边界。 */
export const MIN_INTERVAL_MINUTES = 5;
export const MAX_INTERVAL_MINUTES = 10_080;
const MAX_PROMPT_LENGTH = 5_000;
const MAX_ERROR_LENGTH = 500;
/** 运行历史最多保留的条数。 */
const MAX_HISTORY = 20;
/** 连续失败自动暂停的默认阈值与允许范围（与前端 1-20 对齐）。 */
const DEFAULT_AUTO_PAUSE_AFTER = 5;
const MIN_AUTO_PAUSE_AFTER = 1;
const MAX_AUTO_PAUSE_AFTER = 20;
/** 启动时 nextRunAt 过期超过这个时长就重算，避免重启后补跑一堆旧任务。 */
const OVERDUE_GRACE_MS = 5 * 60_000;

/** 一次运行的历史记录。skipped 表示因为上一次会话还在跑而主动跳过。 */
export interface ScheduleRun {
  at: string;
  ok: boolean;
  skipped?: boolean;
  sessionId?: string;
  error?: string;
}

/** 一条按固定间隔或 cron 重复的日程：每次到点都用固定 prompt 新建一个对话。 */
export interface Schedule {
  id: string;
  projectId: string;
  prompt: string;
  providerId: string;
  model: string;
  effort: Effort;
  /** 旧字段：固定间隔分钟数；没有 cron 时生效。 */
  intervalMinutes?: number;
  /** 5 段 cron 表达式；存在时优先于 intervalMinutes。 */
  cron?: string;
  /** IANA 时区或 `local`；缺省按服务器本地时区。 */
  cronTimezone?: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  nextRunAt: string;
  lastRunAt?: string;
  lastError?: string;
  /** 最近一次成功创建的会话；skipIfRunning 用它判断是否仍在运行。 */
  lastSessionId?: string;
  /** 最近运行历史，最多 20 条。 */
  history?: ScheduleRun[];
  /** 上一次运行的会话仍活跃时跳过本次。 */
  skipIfRunning?: boolean;
  /** 连续失败次数；成功清零。 */
  consecutiveFailures?: number;
  /** 连续失败达到这个次数后自动暂停；默认 5。 */
  autoPauseAfter?: number;
  /** 自动暂停的原因。 */
  pausedReason?: string;
  /** 开启后可以用 /api/hooks/schedules/<webhookToken> 触发一次运行。 */
  webhookEnabled?: boolean;
  /** 32 字节随机 hex；关闭 webhook 后保留，重新开启沿用同一个 URL。 */
  webhookToken?: string;
  /** 触发时把请求体附在 prompt 后面（默认不附带）。 */
  webhookIncludePayload?: boolean;
}

export interface CreateScheduleInput {
  projectId: string;
  prompt: string;
  providerId: string;
  model: string;
  effort: Effort;
  intervalMinutes?: number;
  cron?: string;
  cronTimezone?: string;
  skipIfRunning?: boolean;
  autoPauseAfter?: number;
  enabled?: boolean;
}

export interface SchedulePatch {
  enabled?: boolean;
  intervalMinutes?: number;
  prompt?: string;
  /** null 或空字符串表示清掉 cron、切回固定间隔。 */
  cron?: string | null;
  cronTimezone?: string;
  skipIfRunning?: boolean;
  autoPauseAfter?: number;
  webhookEnabled?: boolean;
  webhookIncludePayload?: boolean;
  /**
   * 轮换契约：传 true 生成新的 webhook token，旧 URL 立即失效；
   * 不影响 webhookEnabled 本身。关闭 webhook 后再开启会沿用旧 token，
   * 想换 URL 必须显式轮换。
   */
  rotateWebhookToken?: boolean;
}

export interface MarkRunResult {
  lastRunAt: Date;
  nextRunAt: Date;
  lastError?: string;
  /** 成功创建会话时记录，供 skipIfRunning 判断。 */
  sessionId?: string;
  /** 本次因为上一次会话仍活跃而跳过。 */
  skipped?: boolean;
  /** 强制停用并记录原因（例如下一次运行时间无法计算）。 */
  pauseReason?: string;
}

function schedulesPath(dataDir: string): string {
  return path.join(dataDir, "schedules.json");
}

function assertInterval(value: unknown): asserts value is number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < MIN_INTERVAL_MINUTES || value > MAX_INTERVAL_MINUTES) {
    throw new Error(`间隔必须是 ${MIN_INTERVAL_MINUTES} 到 ${MAX_INTERVAL_MINUTES} 分钟的整数`);
  }
}

function normalizeAutoPauseAfter(value: unknown): number {
  if (
    typeof value !== "number"
    || !Number.isInteger(value)
    || value < MIN_AUTO_PAUSE_AFTER
    || value > MAX_AUTO_PAUSE_AFTER
  ) {
    throw new Error(`自动暂停次数必须是 ${MIN_AUTO_PAUSE_AFTER} 到 ${MAX_AUTO_PAUSE_AFTER} 的整数`);
  }
  return value;
}

function normalizePrompt(value: unknown): string {
  if (typeof value !== "string") throw new Error("prompt 不能为空");
  const prompt = value.trim();
  if (!prompt) throw new Error("prompt 不能为空");
  if (prompt.length > MAX_PROMPT_LENGTH) throw new Error(`prompt 太长（最多 ${MAX_PROMPT_LENGTH} 字）`);
  return prompt;
}

function normalizeName(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} 不能为空`);
  return value.trim();
}

function normalizeCron(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("cron 表达式不能为空");
  const expression = value.trim();
  // 创建/更新时就解析一次，非法表达式尽早返回 400。
  parseCron(expression);
  return expression;
}

function normalizeCronTimezone(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("时区不能为空");
  const timeZone = value.trim();
  assertValidTimeZone(timeZone);
  return timeZone;
}

/** webhook 用高熵 URL token，避免被猜到；32 字节 hex 足够。 */
function generateWebhookToken(): string {
  return randomBytes(32).toString("hex");
}

function normalizeWebhookToken(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("webhookToken 无效");
  return value.trim();
}

function readRun(value: unknown): ScheduleRun {
  if (!value || typeof value !== "object") throw new Error("history 条目格式不对");
  const record = value as Record<string, unknown>;
  const at = normalizeTimestamp(record.at);
  if (typeof record.ok !== "boolean") throw new Error("history.ok 无效");
  if (record.skipped !== undefined && typeof record.skipped !== "boolean") {
    throw new Error("history.skipped 无效");
  }
  if (record.sessionId !== undefined && typeof record.sessionId !== "string") {
    throw new Error("history.sessionId 无效");
  }
  if (record.error !== undefined && typeof record.error !== "string") {
    throw new Error("history.error 无效");
  }
  return {
    at,
    ok: record.ok,
    ...(record.skipped === undefined ? {} : { skipped: record.skipped }),
    ...(record.sessionId === undefined ? {} : { sessionId: record.sessionId }),
    ...(record.error === undefined ? {} : { error: record.error }),
  };
}

function readHistory(value: unknown): ScheduleRun[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error("history 无效");
  const runs: ScheduleRun[] = [];
  // 单条历史坏掉只丢弃这一条，不能让整条日程在加载时被跳过。
  for (const item of value.slice(-MAX_HISTORY)) {
    try {
      runs.push(readRun(item));
    } catch (error) {
      console.warn(
        `跳过无法读取的日程历史条目: ${error instanceof Error ? error.message : "格式不对"}`,
      );
    }
  }
  return runs;
}

function readStored(value: unknown): Schedule {
  if (!value || typeof value !== "object") throw new Error("日程格式不对");
  const record = value as Record<string, unknown>;
  const id = normalizeName(record.id, "id");
  const projectId = normalizeName(record.projectId, "projectId");
  const prompt = normalizePrompt(record.prompt);
  const providerId = normalizeName(record.providerId, "providerId");
  const model = normalizeName(record.model, "model");
  if (!isEffort(record.effort)) throw new Error("effort 无效");
  // 旧数据只有 intervalMinutes；新数据可能只有 cron。两者都没有才视为坏条目。
  const intervalMinutes = record.intervalMinutes === undefined ? undefined : record.intervalMinutes;
  if (intervalMinutes !== undefined) assertInterval(intervalMinutes);
  const cron = record.cron === undefined ? undefined : normalizeCron(record.cron);
  if (intervalMinutes === undefined && cron === undefined) {
    throw new Error("缺少运行间隔或 cron 表达式");
  }
  const cronTimezone = record.cronTimezone === undefined
    ? undefined
    : normalizeCronTimezone(record.cronTimezone);
  if (typeof record.enabled !== "boolean") throw new Error("enabled 无效");
  const createdAt = normalizeTimestamp(record.createdAt);
  const updatedAt = normalizeTimestamp(record.updatedAt);
  const nextRunAt = normalizeTimestamp(record.nextRunAt);
  const lastRunAt = record.lastRunAt === undefined ? undefined : normalizeTimestamp(record.lastRunAt);
  if (record.lastError !== undefined && typeof record.lastError !== "string") throw new Error("lastError 无效");
  if (record.lastSessionId !== undefined && typeof record.lastSessionId !== "string") {
    throw new Error("lastSessionId 无效");
  }
  if (record.skipIfRunning !== undefined && typeof record.skipIfRunning !== "boolean") {
    throw new Error("skipIfRunning 无效");
  }
  if (
    record.consecutiveFailures !== undefined
    && (typeof record.consecutiveFailures !== "number"
      || !Number.isInteger(record.consecutiveFailures)
      || record.consecutiveFailures < 0)
  ) {
    throw new Error("consecutiveFailures 无效");
  }
  const autoPauseAfter = record.autoPauseAfter === undefined
    ? undefined
    : normalizeAutoPauseAfter(record.autoPauseAfter);
  if (record.pausedReason !== undefined && typeof record.pausedReason !== "string") {
    throw new Error("pausedReason 无效");
  }
  if (record.webhookEnabled !== undefined && typeof record.webhookEnabled !== "boolean") {
    throw new Error("webhookEnabled 无效");
  }
  if (record.webhookIncludePayload !== undefined && typeof record.webhookIncludePayload !== "boolean") {
    throw new Error("webhookIncludePayload 无效");
  }
  const webhookToken = record.webhookToken === undefined
    ? undefined
    : normalizeWebhookToken(record.webhookToken);
  const history = readHistory(record.history);

  return {
    id,
    projectId,
    prompt,
    providerId,
    model,
    effort: record.effort,
    ...(intervalMinutes === undefined ? {} : { intervalMinutes }),
    ...(cron === undefined ? {} : { cron }),
    ...(cronTimezone === undefined ? {} : { cronTimezone }),
    enabled: record.enabled,
    createdAt,
    updatedAt,
    nextRunAt,
    ...(lastRunAt === undefined ? {} : { lastRunAt }),
    ...(record.lastError === undefined ? {} : { lastError: record.lastError }),
    ...(record.lastSessionId === undefined ? {} : { lastSessionId: record.lastSessionId }),
    ...(history === undefined ? {} : { history }),
    ...(record.skipIfRunning === undefined ? {} : { skipIfRunning: record.skipIfRunning }),
    ...(record.consecutiveFailures === undefined ? {} : { consecutiveFailures: record.consecutiveFailures }),
    ...(autoPauseAfter === undefined ? {} : { autoPauseAfter }),
    ...(record.pausedReason === undefined ? {} : { pausedReason: record.pausedReason }),
    ...(record.webhookEnabled === undefined ? {} : { webhookEnabled: record.webhookEnabled }),
    ...(webhookToken === undefined ? {} : { webhookToken }),
    ...(record.webhookIncludePayload === undefined ? {} : { webhookIncludePayload: record.webhookIncludePayload }),
  };
}

function normalizeTimestamp(value: unknown): string {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) throw new Error("时间格式不对");
  return new Date(value).toISOString();
}

function isTimestamp(value: string): boolean {
  return !Number.isNaN(Date.parse(value));
}

/**
 * 按日程配置计算下一次运行时间：cron 优先，否则用固定间隔。
 * 对外导出给 runner 复用，保证 store 和 runner 用同一套规则。
 */
export function nextRunAtFor(
  schedule: Pick<Schedule, "cron" | "cronTimezone" | "intervalMinutes">,
  from: Date,
): string {
  if (schedule.cron) {
    return nextCronTime(schedule.cron, schedule.cronTimezone ?? "local", from).toISOString();
  }
  if (typeof schedule.intervalMinutes !== "number") {
    throw new Error("定时任务缺少运行间隔或 cron 表达式");
  }
  return new Date(from.getTime() + schedule.intervalMinutes * 60_000).toISOString();
}

/** 列表与持久化顺序：创建时间升序，同一时刻按 id。 */
function compareSchedules(
  a: Pick<Schedule, "createdAt" | "id">,
  b: Pick<Schedule, "createdAt" | "id">,
): number {
  const byCreated = a.createdAt.localeCompare(b.createdAt);
  return byCreated !== 0 ? byCreated : a.id.localeCompare(b.id);
}

/** schedules.json 的读写。所有写操作立即落盘，先写临时文件再 rename。 */
export class ScheduleStore {
  private schedules = new Map<string, Schedule>();
  /**
   * 与 schedules 同步维护的 id 有序数组（createdAt/id 不会变，只有增删需要调整）。
   * 这样 list()/due() 不需要每次全量排序；排序只在写入单条时做局部插入。
   */
  private order: string[] = [];
  private readonly file: string;
  private readonly now: () => Date;

  constructor(private dataDir: string, now: () => Date = () => new Date()) {
    this.file = schedulesPath(dataDir);
    this.now = now;
    this.load();
  }

  private load(): void {
    this.order = [];
    if (!fs.existsSync(this.file)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(this.file, "utf8"));
    } catch {
      throw new Error(`无法读取日程文件 ${this.file}`);
    }
    if (!Array.isArray(parsed)) throw new Error(`无法读取日程文件 ${this.file}`);
    // 单条坏数据只跳过并告警，和 store.ts 的策略一致；整份文件坏掉才报错。
    for (const item of parsed) {
      try {
        const schedule = readStored(item);
        this.schedules.set(schedule.id, schedule);
      } catch (error) {
        console.warn(
          `跳过无法读取的日程条目 ${this.file}: ${error instanceof Error ? error.message : "格式不对"}`,
        );
      }
    }
    this.order = [...this.schedules.values()]
      .sort(compareSchedules)
      .map((schedule) => schedule.id);
    this.normalizeOverdueCron();
  }

  /**
   * cron 日程的 nextRunAt 如果已经过期超过 5 分钟（例如服务停了一晚），
   * 启动时直接重算到下一次，避免重启后把错过的分钟全部补跑一遍。
   */
  private normalizeOverdueCron(): void {
    const now = this.now();
    const cutoff = now.getTime() - OVERDUE_GRACE_MS;
    let changed = false;
    for (const [id, schedule] of this.schedules) {
      if (!schedule.cron) continue;
      if (!isTimestamp(schedule.nextRunAt) || Date.parse(schedule.nextRunAt) >= cutoff) continue;
      try {
        const nextRunAt = nextRunAtFor(schedule, now);
        this.schedules.set(id, { ...schedule, nextRunAt });
        changed = true;
      } catch (error) {
        // 坏表达式或时区不阻塞启动；保留旧值，交给用户修正。
        console.warn(
          `无法重算日程 ${id} 的下一次运行时间: ${error instanceof Error ? error.message : "未知错误"}`,
        );
      }
    }
    if (!changed) return;
    try {
      this.persist();
    } catch (error) {
      // 启动时只读挂载等情况下内存仍然可用；下一次写操作会再尝试落盘。
      console.warn(`重算日程后无法写入 ${this.file}:`, error);
    }
  }

  private persist(): void {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const body = JSON.stringify(this.sorted(), null, 2);
    const tmp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, body, { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (error) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // 临时文件可能根本没写出来，忽略清理失败。
      }
      throw error;
    }
  }

  /**
   * 先改内存再落盘；写盘失败时执行 rollback 恢复被改动的那一条（不再克隆
   * 整张 Map），然后重新抛出，避免内存里留下磁盘上没有的半截状态。
   */
  private commit(apply: () => void, rollback: () => void): void {
    apply();
    try {
      this.persist();
    } catch (error) {
      rollback();
      throw error;
    }
  }

  /** 按维护好的顺序返回 live 引用（调用方需要副本时自行 clone）。 */
  private sorted(): Schedule[] {
    const result: Schedule[] = [];
    for (const id of this.order) {
      const schedule = this.schedules.get(id);
      if (schedule) result.push(schedule);
    }
    return result;
  }

  /** 在有序数组中按 (createdAt, id) 插入。 */
  private insertOrder(schedule: Schedule): number {
    let low = 0;
    let high = this.order.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      const other = this.schedules.get(this.order[mid]!);
      if (other && compareSchedules(other, schedule) <= 0) low = mid + 1;
      else high = mid;
    }
    this.order.splice(low, 0, schedule.id);
    return low;
  }

  private get(id: string): Schedule | undefined {
    return this.schedules.get(id);
  }

  /** 按 id 直接取（返回副本）；供 runner 避免 list().find()。 */
  getById(id: string): Schedule | undefined {
    const schedule = this.schedules.get(id);
    return schedule ? { ...schedule } : undefined;
  }

  list(projectId?: string): Schedule[] {
    return this.sorted()
      .filter((schedule) => projectId === undefined || schedule.projectId === projectId)
      .map((schedule) => ({ ...schedule }));
  }

  create(input: CreateScheduleInput): Schedule {
    const projectId = normalizeName(input.projectId, "projectId");
    const prompt = normalizePrompt(input.prompt);
    const providerId = normalizeName(input.providerId, "providerId");
    const model = normalizeName(input.model, "model");
    if (!isEffort(input.effort)) throw new Error("effort 必须是 low、medium、high、xhigh 或 max");
    const intervalMinutes = input.intervalMinutes === undefined ? undefined : input.intervalMinutes;
    if (intervalMinutes !== undefined) assertInterval(intervalMinutes);
    const cron = input.cron === undefined ? undefined : normalizeCron(input.cron);
    if (intervalMinutes === undefined && cron === undefined) {
      throw new Error("需要间隔或 cron 表达式");
    }
    const cronTimezone = input.cronTimezone === undefined
      ? undefined
      : normalizeCronTimezone(input.cronTimezone);
    if (input.enabled !== undefined && typeof input.enabled !== "boolean") {
      throw new Error("enabled 必须是布尔值");
    }
    if (input.skipIfRunning !== undefined && typeof input.skipIfRunning !== "boolean") {
      throw new Error("skipIfRunning 必须是布尔值");
    }
    const autoPauseAfter = input.autoPauseAfter === undefined
      ? DEFAULT_AUTO_PAUSE_AFTER
      : normalizeAutoPauseAfter(input.autoPauseAfter);

    const at = this.now();
    const schedule: Schedule = {
      id: randomUUID(),
      projectId,
      prompt,
      providerId,
      model,
      effort: input.effort,
      ...(intervalMinutes === undefined ? {} : { intervalMinutes }),
      ...(cron === undefined ? {} : { cron }),
      ...(cronTimezone === undefined ? {} : { cronTimezone }),
      enabled: input.enabled ?? true,
      createdAt: at.toISOString(),
      updatedAt: at.toISOString(),
      nextRunAt: nextRunAtFor({ cron, cronTimezone, intervalMinutes }, at),
      history: [],
      skipIfRunning: input.skipIfRunning ?? false,
      autoPauseAfter,
    };
    this.commit(
      () => {
        this.schedules.set(schedule.id, schedule);
        this.insertOrder(schedule);
      },
      () => {
        this.schedules.delete(schedule.id);
        this.order = this.order.filter((item) => item !== schedule.id);
      },
    );
    return { ...schedule };
  }

  update(id: string, patch: SchedulePatch): Schedule {
    const schedule = this.get(id);
    if (!schedule) throw new Error("找不到定时任务");

    // 全部先校验/规范化到局部变量；任何一项失败都不会碰到内存。
    let prompt = schedule.prompt;
    if (patch.prompt !== undefined) prompt = normalizePrompt(patch.prompt);

    let intervalMinutes = schedule.intervalMinutes;
    let intervalChanged = false;
    if (patch.intervalMinutes !== undefined) {
      assertInterval(patch.intervalMinutes);
      if (patch.intervalMinutes !== intervalMinutes) {
        intervalMinutes = patch.intervalMinutes;
        intervalChanged = true;
      }
    }

    let cron = schedule.cron;
    let cronChanged = false;
    if (patch.cron !== undefined) {
      if (patch.cron !== null && typeof patch.cron !== "string") {
        throw new Error("cron 必须是字符串");
      }
      const cleared = patch.cron === null || (typeof patch.cron === "string" && patch.cron.trim() === "");
      const nextCron = cleared ? undefined : normalizeCron(patch.cron);
      if (nextCron !== cron) {
        cron = nextCron;
        cronChanged = true;
      }
    }

    let cronTimezone = schedule.cronTimezone;
    let timezoneChanged = false;
    if (patch.cronTimezone !== undefined) {
      if (typeof patch.cronTimezone !== "string") throw new Error("时区必须是字符串");
      const nextZone = patch.cronTimezone.trim() ? normalizeCronTimezone(patch.cronTimezone) : undefined;
      if (nextZone !== cronTimezone) {
        cronTimezone = nextZone;
        timezoneChanged = true;
      }
    }
    // 切回固定间隔时顺手清掉只在 cron 下生效的时区。
    if (cronChanged && cron === undefined && timezoneChanged === false) {
      cronTimezone = undefined;
      timezoneChanged = schedule.cronTimezone !== undefined;
    }
    if (intervalMinutes === undefined && cron === undefined) {
      throw new Error("需要间隔或 cron 表达式");
    }

    if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") {
      throw new Error("enabled 必须是布尔值");
    }
    if (patch.skipIfRunning !== undefined && typeof patch.skipIfRunning !== "boolean") {
      throw new Error("skipIfRunning 必须是布尔值");
    }
    const skipIfRunning = patch.skipIfRunning ?? schedule.skipIfRunning;

    let autoPauseAfter = schedule.autoPauseAfter;
    if (patch.autoPauseAfter !== undefined) autoPauseAfter = normalizeAutoPauseAfter(patch.autoPauseAfter);

    if (patch.webhookEnabled !== undefined && typeof patch.webhookEnabled !== "boolean") {
      throw new Error("webhookEnabled 必须是布尔值");
    }
    if (patch.webhookIncludePayload !== undefined && typeof patch.webhookIncludePayload !== "boolean") {
      throw new Error("webhookIncludePayload 必须是布尔值");
    }
    if (patch.rotateWebhookToken !== undefined && typeof patch.rotateWebhookToken !== "boolean") {
      throw new Error("rotateWebhookToken 必须是布尔值");
    }
    const webhookEnabled = patch.webhookEnabled ?? schedule.webhookEnabled ?? false;
    const webhookIncludePayload = patch.webhookIncludePayload ?? schedule.webhookIncludePayload ?? false;
    // 开启时没有 token 才生成；关闭后 token 保留，重新开启沿用同一个 URL。
    // 轮换显式传 rotateWebhookToken: true，只换 token，不改变启用状态。
    let webhookToken = schedule.webhookToken;
    if (patch.rotateWebhookToken === true || (webhookEnabled && !webhookToken)) {
      webhookToken = generateWebhookToken();
    }

    const enabled = patch.enabled ?? schedule.enabled;
    const enabling = enabled && !schedule.enabled;
    const at = this.now();
    let nextRunAt = schedule.nextRunAt;
    // 从关到开或 cron/间隔/时区变化时从现在起重新计算，避免补跑错过的次数。
    if (intervalChanged || cronChanged || timezoneChanged || enabling) {
      nextRunAt = nextRunAtFor({ cron, cronTimezone, intervalMinutes }, at);
    }

    // 重新启用自动暂停的日程时清零失败计数，否则下一次失败会立刻再次暂停。
    let consecutiveFailures = schedule.consecutiveFailures;
    let pausedReason = schedule.pausedReason;
    if (enabling) {
      consecutiveFailures = 0;
      pausedReason = undefined;
    } else if (patch.enabled === false) {
      pausedReason = undefined;
    }

    const next: Schedule = {
      ...schedule,
      prompt,
      enabled,
      nextRunAt,
      updatedAt: at.toISOString(),
    };
    if (intervalMinutes === undefined) delete next.intervalMinutes;
    else next.intervalMinutes = intervalMinutes;
    if (cron === undefined) delete next.cron;
    else next.cron = cron;
    if (cronTimezone === undefined) delete next.cronTimezone;
    else next.cronTimezone = cronTimezone;
    if (skipIfRunning === undefined) delete next.skipIfRunning;
    else next.skipIfRunning = skipIfRunning;
    if (autoPauseAfter === undefined) delete next.autoPauseAfter;
    else next.autoPauseAfter = autoPauseAfter;
    if (consecutiveFailures === undefined) delete next.consecutiveFailures;
    else next.consecutiveFailures = consecutiveFailures;
    if (pausedReason === undefined) delete next.pausedReason;
    else next.pausedReason = pausedReason;
    if (webhookEnabled) next.webhookEnabled = true;
    else delete next.webhookEnabled;
    if (webhookToken === undefined) delete next.webhookToken;
    else next.webhookToken = webhookToken;
    if (webhookIncludePayload) next.webhookIncludePayload = true;
    else delete next.webhookIncludePayload;

    this.commit(
      () => {
        this.schedules.set(id, next);
      },
      () => {
        this.schedules.set(id, schedule);
      },
    );
    return { ...next };
  }

  remove(id: string): boolean {
    const schedule = this.schedules.get(id);
    if (!schedule) return false;
    const index = this.order.indexOf(id);
    this.commit(
      () => {
        this.schedules.delete(id);
        if (index >= 0) this.order.splice(index, 1);
      },
      () => {
        this.schedules.set(id, schedule);
        if (index >= 0) this.order.splice(index, 0, id);
        else this.insertOrder(schedule);
      },
    );
    return true;
  }

  due(now: Date): Schedule[] {
    const cutoff = now.getTime();
    const result: Schedule[] = [];
    for (const id of this.order) {
      const schedule = this.schedules.get(id);
      if (!schedule || !schedule.enabled) continue;
      if (Date.parse(schedule.nextRunAt) <= cutoff) result.push({ ...schedule });
    }
    return result;
  }

  /** 最近一个启用日程的 nextRunAt（毫秒时间戳）；没有启用日程时返回 null。 */
  nextEnabledRunAt(exclude?: ReadonlySet<string>): number | null {
    let next: number | null = null;
    for (const schedule of this.schedules.values()) {
      if (!schedule.enabled) continue;
      if (exclude?.has(schedule.id)) continue;
      const at = Date.parse(schedule.nextRunAt);
      if (!Number.isFinite(at)) continue;
      if (next === null || at < next) next = at;
    }
    return next;
  }

  /**
   * 运行结束后更新状态：追加 history、更新 lastRunAt/nextRunAt/lastError、
   * 维护连续失败次数并在达到阈值时自动暂停。只落盘一次。
   * 日程已被删除时幂等返回 undefined。
   */
  markRun(id: string, result: MarkRunResult): Schedule | undefined {
    const schedule = this.get(id);
    if (!schedule) return undefined;

    const at = result.lastRunAt.toISOString();
    const skipped = result.skipped === true;
    const ok = result.lastError === undefined;
    const error = result.lastError === undefined
      ? undefined
      : result.lastError.slice(0, MAX_ERROR_LENGTH);
    const entry: ScheduleRun = {
      at,
      ok,
      ...(skipped ? { skipped: true } : {}),
      ...(result.sessionId ? { sessionId: result.sessionId } : {}),
      ...(error === undefined ? {} : { error }),
    };
    const history = [...(schedule.history ?? []), entry].slice(-MAX_HISTORY);

    let consecutiveFailures = schedule.consecutiveFailures ?? 0;
    let enabled = schedule.enabled;
    let pausedReason = schedule.pausedReason;
    let lastError = schedule.lastError;
    if (skipped) {
      // 跳过不算失败，也不改动 lastError / 连续失败计数。
    } else if (ok) {
      consecutiveFailures = 0;
      lastError = undefined;
      pausedReason = undefined;
    } else {
      consecutiveFailures += 1;
      lastError = error;
      const threshold = schedule.autoPauseAfter ?? DEFAULT_AUTO_PAUSE_AFTER;
      if (enabled && consecutiveFailures >= threshold) {
        enabled = false;
        pausedReason = `连续失败 ${consecutiveFailures} 次，已自动暂停`;
      }
    }
    // 调度本身无法继续（例如 cron 下一次超过 366 天）时强制停用，避免反复补跑。
    if (result.pauseReason !== undefined) {
      enabled = false;
      pausedReason = result.pauseReason;
    }

    const next: Schedule = {
      ...schedule,
      history,
      consecutiveFailures,
      enabled,
      lastRunAt: at,
      nextRunAt: normalizeTimestamp(result.nextRunAt.toISOString()),
      updatedAt: at,
    };
    if (lastError === undefined) delete next.lastError;
    else next.lastError = lastError;
    if (pausedReason === undefined) delete next.pausedReason;
    else next.pausedReason = pausedReason;
    if (result.sessionId) next.lastSessionId = result.sessionId;
    // 失败/跳过时保留上一次成功的 lastSessionId，skipIfRunning 仍能看住它。

    this.commit(
      () => {
        this.schedules.set(id, next);
      },
      () => {
        this.schedules.set(id, schedule);
      },
    );
    return { ...next };
  }
}

export interface ScheduleRunResult {
  scheduleId: string;
  ok: boolean;
  skipped?: boolean;
  sessionId?: string;
  error?: string;
}

export interface ScheduleRunnerDeps {
  store: ScheduleStore;
  createSession: (schedule: Schedule) => Promise<{ id: string } | void>;
  /** 判断上次运行创建的会话是否仍活跃；不传则永不跳过。 */
  sessionActive?: (id: string) => boolean;
  now?: () => Date;
  tickMs?: number;
}

/** 已到点但暂不能跑（例如同一日程仍在途/markRun 失败）时的最小重试间隔。 */
const MIN_RETRY_DELAY_MS = 1_000;
/**
 * nextRunAt 计算失败时的兜底推进量（约 100 年）。同时会强制停用日程，
 * 这里只需保证 due() 不再恒为真，不会继续每轮创建会话。
 */
const FALLBACK_NEXT_MS = 100 * 366 * 86_400_000;
/**
 * markRun 落盘失败（磁盘满、数据目录只读等）后的进程内冷却时间。
 * 冷却期内自动到点不再尝试，避免每个 tick 都创建新会话；手动运行不受限制。
 */
const PERSIST_FAILURE_COOLDOWN_MS = 5 * 60_000;

/** 到点后逐条串行创建对话，避免同时开太多 worktree。 */
export class ScheduleRunner {
  private readonly store: ScheduleStore;
  private readonly createSession: (schedule: Schedule) => Promise<{ id: string } | void>;
  private readonly sessionActive: ((id: string) => boolean) | undefined;
  private readonly now: () => Date;
  private readonly tickMs: number;
  /** 在跑的日程 id：同时在途的 tick 不会对同一条重复创建对话。 */
  private readonly inFlight = new Set<string>();
  /** markRun 落盘失败后的冷却截止时间（毫秒时间戳），按日程 id 记录。 */
  private readonly persistFailureUntil = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private started = false;
  /** tick/重排异常的按 context 节流日志时间。 */
  private readonly errorLogAt = new Map<string, number>();

  constructor(deps: ScheduleRunnerDeps) {
    this.store = deps.store;
    this.createSession = deps.createSession;
    this.sessionActive = deps.sessionActive;
    this.now = deps.now ?? (() => new Date());
    this.tickMs = deps.tickMs ?? 30_000;
  }

  private findSchedule(id: string): Schedule | undefined {
    return this.store.getById(id);
  }

  /**
   * 计算下一次运行时间。cron 下一次超出 366 天（闰日、永不命中的表达式等）
   * 或其他计算失败时不能抛出去：否则 markRun 永远不会执行，due() 会一直为真，
   * 调度器每轮都会重复创建会话。失败时返回一个足够远的兜底时间并带上原因，
   * 由调用方写进失败历史并强制停用。
   */
  private planNextRun(schedule: Schedule, from: Date): { nextRunAt: Date; failure?: string } {
    try {
      return { nextRunAt: new Date(nextRunAtFor(schedule, from)) };
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, MAX_ERROR_LENGTH);
      return {
        nextRunAt: new Date(from.getTime() + FALLBACK_NEXT_MS),
        failure: `无法计算下一次运行时间：${message}`,
      };
    }
  }

  /** 冷却中返回 true；顺便清理已经过期的记录。 */
  private inPersistCooldown(id: string): boolean {
    const until = this.persistFailureUntil.get(id);
    if (until === undefined) return false;
    if (until <= this.now().getTime()) {
      this.persistFailureUntil.delete(id);
      return false;
    }
    return true;
  }

  /** 当前仍在冷却中的日程 id，用于排下次唤醒时跳过它们。 */
  private activeCooldowns(): Set<string> {
    const now = this.now().getTime();
    const ids = new Set<string>();
    for (const [id, until] of this.persistFailureUntil) {
      if (until <= now) this.persistFailureUntil.delete(id);
      else ids.add(id);
    }
    return ids;
  }

  /**
   * 写运行结果。落盘失败时 commit 已经回滚内存，nextRunAt 不会前进；这里记一条
   * 进程内冷却，防止 due() 恒真导致每个 tick 重复创建会话。
   * 返回错误文案，成功为 undefined。
   */
  private markRunOrCooldown(id: string, result: MarkRunResult): string | undefined {
    try {
      this.store.markRun(id, result);
      return undefined;
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, MAX_ERROR_LENGTH);
      this.persistFailureUntil.set(id, this.now().getTime() + PERSIST_FAILURE_COOLDOWN_MS);
      this.reportTickError(`定时任务状态写入失败（${id}）`, error);
      return message;
    }
  }

  /**
   * 跑一条日程。执行前重新查存储，确认它仍然存在且启用；否则返回 null 跳过。
   * mode === "due" 时还要求它仍然到点：runDue 用的是开头快照，期间可能已被
   * runNow 或重叠 tick 跑过并推进了 nextRunAt，不能再用旧快照补跑一次。
   *
   * skipIfRunning 只在自动到点运行时生效，且检查发生在 createSession 与
   * markRun 之前：命中后直接写一条 skipped 历史并推进 nextRunAt。
   * 手动「立即运行」不受 skip 限制。
   */
  private async runOne(
    id: string,
    mode: "due" | "now",
    options: { promptOverride?: string } = {},
  ): Promise<ScheduleRunResult | null> {
    this.inFlight.add(id);
    try {
      const schedule = this.findSchedule(id);
      if (!schedule || !schedule.enabled) return null;
      const startedAt = this.now();
      if (mode === "due" && Date.parse(schedule.nextRunAt) > startedAt.getTime()) return null;

      if (mode === "due" && schedule.skipIfRunning && schedule.lastSessionId) {
        const active = this.sessionActive?.(schedule.lastSessionId) ?? false;
        if (active) {
          const latest = this.findSchedule(id);
          if (!latest) return { scheduleId: id, ok: false, error: "定时任务已被删除" };
          const plan = this.planNextRun(latest, startedAt);
          const writeError = this.markRunOrCooldown(id, {
            lastRunAt: startedAt,
            nextRunAt: plan.nextRunAt,
            ...(plan.failure === undefined
              ? { skipped: true }
              : { lastError: plan.failure, pauseReason: plan.failure }),
          });
          if (writeError !== undefined) {
            return { scheduleId: id, ok: false, error: `定时任务状态写入失败：${writeError}` };
          }
          return plan.failure === undefined
            ? { scheduleId: id, ok: true, skipped: true }
            : { scheduleId: id, ok: false, error: plan.failure };
        }
      }

      // 只覆盖传给 createSession 的 prompt，不写回日程本身；webhook 附带请求体时用。
      const sessionSchedule = options.promptOverride === undefined
        ? schedule
        : { ...schedule, prompt: options.promptOverride };
      const result = await this.createSession(sessionSchedule);
      const latest = this.findSchedule(id);
      if (!latest) return { scheduleId: id, ok: false, error: "定时任务已被删除" };
      const sessionId = result?.id;
      // 先算好下一次并保证无论如何都执行 markRun：会话已经创建，绝不能因为
      // 下一次时间算不出来而跳过落盘，否则 due() 会一直命中并重复创建会话。
      const plan = this.planNextRun(latest, this.now());
      const writeError = this.markRunOrCooldown(id, {
        lastRunAt: this.now(),
        nextRunAt: plan.nextRunAt,
        ...(typeof sessionId === "string" && sessionId ? { sessionId } : {}),
        ...(plan.failure === undefined ? {} : { lastError: plan.failure, pauseReason: plan.failure }),
      });
      if (writeError !== undefined) {
        return {
          scheduleId: id,
          ok: false,
          error: `定时任务状态写入失败：${writeError}`,
          ...(typeof sessionId === "string" && sessionId ? { sessionId } : {}),
        };
      }
      return {
        scheduleId: id,
        ok: plan.failure === undefined,
        ...(typeof sessionId === "string" && sessionId ? { sessionId } : {}),
        ...(plan.failure === undefined ? {} : { error: plan.failure }),
      };
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, MAX_ERROR_LENGTH);
      // 失败的日程同样推进到下一个周期；已被删除时 markRun 幂等跳过。
      const latest = this.findSchedule(id);
      let writeError: string | undefined;
      if (latest) {
        const plan = this.planNextRun(latest, this.now());
        writeError = this.markRunOrCooldown(id, {
          lastRunAt: this.now(),
          nextRunAt: plan.nextRunAt,
          lastError: message,
          ...(plan.failure === undefined ? {} : { pauseReason: plan.failure }),
        });
      }
      return {
        scheduleId: id,
        ok: false,
        error: writeError === undefined ? message : `${message}（状态写入失败：${writeError}）`,
      };
    } finally {
      this.inFlight.delete(id);
    }
  }

  async runDue(): Promise<ScheduleRunResult[]> {
    const results: ScheduleRunResult[] = [];
    for (const schedule of this.store.due(this.now())) {
      if (this.inFlight.has(schedule.id)) continue;
      // 上一次 markRun 落盘失败：冷却期内不再自动运行，避免反复创建会话。
      if (this.inPersistCooldown(schedule.id)) continue;
      try {
        const result = await this.runOne(schedule.id, "due");
        if (result) results.push(result);
      } catch (error) {
        // runOne 自身已经处理业务失败；这里兜底写盘错误等异常，不能中断后面的日程。
        const message = (error instanceof Error ? error.message : String(error)).slice(0, MAX_ERROR_LENGTH);
        results.push({ scheduleId: schedule.id, ok: false, error: message });
      }
    }
    return results;
  }

  /** 「立即运行」：不等到点，直接跑一次并重新计时；不受 skipIfRunning 限制。 */
  async runNow(
    id: string,
    options: { promptOverride?: string } = {},
  ): Promise<{ ok: boolean; sessionId?: string; error?: string }> {
    if (this.inFlight.has(id)) return { ok: false, error: "定时任务正在运行" };
    const schedule = this.findSchedule(id);
    if (!schedule) return { ok: false, error: "找不到定时任务" };
    if (!schedule.enabled) return { ok: false, error: "定时任务已停用" };
    let result: ScheduleRunResult | null;
    try {
      result = await this.runOne(id, "now", options);
    } catch (error) {
      return {
        ok: false,
        error: (error instanceof Error ? error.message : String(error)).slice(0, MAX_ERROR_LENGTH),
      };
    }
    if (!result) {
      return this.findSchedule(id)
        ? { ok: false, error: "定时任务已停用" }
        : { ok: false, error: "找不到定时任务" };
    }
    return {
      ok: result.ok,
      ...(result.sessionId === undefined ? {} : { sessionId: result.sessionId }),
      ...(result.error === undefined ? {} : { error: result.error }),
    };
  }

  /**
   * 只保留一个 setTimeout：睡到最近的 nextRunAt（上限仍是 tickMs）。
   * 触发后先跑一轮 due，再按新的 nextRunAt 重排。
   */
  private tickCap(): number {
    return Number.isFinite(this.tickMs) && this.tickMs > 0 ? this.tickMs : 30_000;
  }

  private reportTickError(context: string, error: unknown): void {
    // 调度异常可能每 1s 出现一次；按 context 各自节流到每分钟一条，避免刷爆日志。
    const now = Date.now();
    const last = this.errorLogAt.get(context) ?? 0;
    if (now - last < 60_000) return;
    this.errorLogAt.set(context, now);
    console.error(`[schedules] ${context}:`, error);
  }

  private scheduleFallback(): void {
    if (!this.started) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick();
    }, this.tickCap());
    this.timer.unref?.();
  }

  private scheduleNext(): void {
    if (!this.started) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const cap = this.tickCap();
    const now = this.now().getTime();
    // 冷却中的日程不要因为 nextRunAt 仍过期而每秒唤醒；先排除它们再取最近时间。
    const next = this.store.nextEnabledRunAt(this.activeCooldowns());
    let delay: number;
    if (next === null) {
      // 没有启用日程：仍按 tick 上限醒来，以便发现新创建/重新启用的日程。
      delay = cap;
    } else {
      const remaining = next - now;
      if (!Number.isFinite(remaining)) {
        // 注入的 now 不可解析（Invalid Date）时退回固定 tick，避免 NaN 造成忙循环。
        delay = cap;
      } else if (remaining <= 0) {
        // 已到点（例如同一条仍在途）时用最小重试间隔，避免忙循环。
        delay = Math.min(cap, MIN_RETRY_DELAY_MS);
      } else {
        delay = Math.min(cap, remaining);
      }
    }
    if (!Number.isFinite(delay) || delay < 1) delay = Math.max(1, cap);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick();
    }, delay);
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    if (!this.started) return;
    try {
      await this.runDue();
    } catch (error) {
      // runDue 内部已逐条兜底；这里只保护调度循环不因意外异常停摆。
      this.reportTickError("runDue 异常", error);
    }
    try {
      this.scheduleNext();
    } catch (error) {
      // 计算下一次唤醒失败时退回到固定 tick，避免抛异常后调度彻底停止。
      this.reportTickError("重排失败，退回固定 tick", error);
      this.scheduleFallback();
    }
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    try {
      this.scheduleNext();
    } catch (error) {
      this.reportTickError("启动调度失败，退回固定 tick", error);
      this.scheduleFallback();
    }
  }

  stop(): void {
    this.started = false;
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
  }
}
