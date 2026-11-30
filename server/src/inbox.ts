import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./atomic-file.js";
import type { BatchWatchView } from "./batch-watch.js";
import type { Schedule } from "./schedules.js";
import type { SessionSummary } from "./types.js";

/** 一次最多接受的 id 数量：批量已读/未读来自页面上的可见列表，不会很长。 */
export const MAX_INBOX_IDS = 500;
/** id 由服务端自己拼出来（`session:<uuid>` 等），长度上限只用来挡住被篡改的请求体。 */
const MAX_ID_LENGTH = 200;
/** 状态保留 90 天：更早的条目对应的会话早已归档，留着只会让状态文件无限增长。 */
export const INBOX_STATE_RETENTION_DAYS = 90;

/**
 * 收件箱条目的类型。前五种来自会话 phase，后两种来自批量监听和定时任务。
 * queued / running 不进收件箱：它们不需要用户做任何事。
 */
export type InboxItemKind =
  | "needs_input"
  | "setup"
  | "failed"
  | "stopped"
  | "completed"
  | "batch_paused"
  | "schedule_failed";

export interface InboxItem {
  /** 稳定 id：同一个会话/监听/定时任务在多次聚合之间保持一致，已读状态才能挂得住。 */
  id: string;
  kind: InboxItemKind;
  /** 0 最紧急；前端按它分组（0-2 待处理，3 最近完成）。 */
  priority: number;
  title: string;
  detail: string;
  projectId?: string;
  sessionId?: string;
  /** 这条消息对应的事件时间，ISO 8601；已读/稍后/归档的判定都以它为准。 */
  eventAt: string;
  unread: boolean;
}

export interface InboxCounts {
  unread: number;
  total: number;
}

export interface InboxResult {
  items: InboxItem[];
  counts: InboxCounts;
  /** 包含被隐藏条目的全部候选 id；只给 prune 用，用来区分「还活着」和「早没了」。 */
  ids: string[];
}

/** 聚合时读取的状态快照：纯数据，让 collectInbox 保持可测的纯函数。 */
export interface InboxStateView {
  readAt: Record<string, string>;
  snoozedUntil: Record<string, string>;
  snoozedAt: Record<string, string>;
  archivedAt: Record<string, string>;
}

export function emptyInboxState(): InboxStateView {
  return { readAt: {}, snoozedUntil: {}, snoozedAt: {}, archivedAt: {} };
}

/** 自带状态码的错误：路由模块不依赖 http.ts 的 HttpError，避免循环引用。 */
export class InboxError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "InboxError";
  }
}

/**
 * 稍后处理期间仍要提前唤醒的类型：这几种都在等人介入，拖着不处理会一直卡住；
 * 其余（已完成/已停止）按用户设定的时间安静等着。
 */
const WAKE_KINDS: ReadonlySet<InboxItemKind> = new Set<InboxItemKind>([
  "needs_input",
  "failed",
  "batch_paused",
  "schedule_failed",
]);

/** 会话 phase → 收件箱类型和优先级；不在表里的 phase（queued/running）不进收件箱。 */
const SESSION_KINDS: Partial<Record<SessionSummary["phase"], { kind: InboxItemKind; priority: number }>> = {
  needs_input: { kind: "needs_input", priority: 0 },
  setup: { kind: "setup", priority: 1 },
  failed: { kind: "failed", priority: 1 },
  stopped: { kind: "stopped", priority: 2 },
  completed: { kind: "completed", priority: 3 },
};

export function sessionItemId(sessionId: string): string {
  return `session:${sessionId}`;
}

/** 详情文本统一压成单行并截断：收件箱是一行一条，换行会把列表撑开。 */
function oneLine(text: string | undefined, max = 300): string {
  if (!text) return "";
  const value = text.replace(/\s+/g, " ").trim();
  return Array.from(value).length > max ? `${Array.from(value).slice(0, max).join("")}…` : value;
}

/** 等待确认的详情：优先用问题原文，其次用工具名，让用户不点进去也知道在等什么。 */
function pendingDetail(session: SessionSummary): string {
  const pending = session.pending;
  if (!pending) return "等待确认";
  const question = pending.questions?.[0]?.question;
  if (question) return oneLine(question);
  if (pending.kind === "permission") {
    return oneLine(pending.toolName ? `等待允许 ${pending.toolName}` : "等待允许工具调用");
  }
  return oneLine(pending.toolName ? `等待回答（${pending.toolName}）` : "等待回答");
}

function sessionDetail(session: SessionSummary, kind: InboxItemKind): string {
  if (kind === "needs_input") return pendingDetail(session);
  if (kind === "failed") return oneLine(session.lastError) || "执行失败";
  if (kind === "setup") return "多模型讨论已创建，等待配置参与模型";
  if (kind === "stopped") return oneLine(session.summary) || "已停止";
  return oneLine(session.summary) || "已完成";
}

/** 时间解析失败时回退：坏时间不能让整条聚合崩掉，用 0 当作「很久以前」。 */
function timeOf(value: string | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** 还没算未读状态的候选条目。 */
type Candidate = Omit<InboxItem, "unread">;

function sessionCandidates(sessions: readonly SessionSummary[]): Candidate[] {
  const items: Candidate[] = [];
  for (const session of sessions) {
    const mapped = SESSION_KINDS[session.phase];
    if (!mapped) continue;
    // runEndedAt 是这一轮真正结束的时间；没有它（例如 setup）才退回 updatedAt。
    const eventAt = session.runEndedAt || session.updatedAt;
    items.push({
      id: sessionItemId(session.id),
      kind: mapped.kind,
      priority: mapped.priority,
      title: session.title || "未命名对话",
      detail: sessionDetail(session, mapped.kind),
      projectId: session.projectId,
      sessionId: session.id,
      eventAt,
    });
  }
  return items;
}

function batchCandidates(watches: readonly BatchWatchView[]): Candidate[] {
  const items: Candidate[] = [];
  for (const watch of watches) {
    if (watch.status !== "paused" && watch.status !== "failed") continue;
    const detail = watch.status === "paused"
      ? oneLine(watch.pauseReason) || "批量监听已暂停"
      : oneLine(watch.lastError) || "批量监听失败";
    items.push({
      id: `batch:${watch.id}`,
      kind: "batch_paused",
      priority: 1,
      title: `批量监听（${watch.targets.length} 个会话）`,
      detail,
      projectId: watch.projectId,
      eventAt: watch.updatedAt,
    });
  }
  return items;
}

function scheduleCandidates(schedules: readonly Schedule[]): Candidate[] {
  const items: Candidate[] = [];
  for (const schedule of schedules) {
    if (!schedule.lastError) continue;
    items.push({
      id: `schedule:${schedule.id}`,
      kind: "schedule_failed",
      priority: 2,
      title: "定时任务执行失败",
      detail: oneLine(schedule.lastError),
      projectId: schedule.projectId,
      // 失败是在某次执行里发生的；没有 lastRunAt（理论上不该出现）才退回 updatedAt。
      eventAt: schedule.lastRunAt || schedule.updatedAt,
    });
  }
  return items;
}

/**
 * 可见性判定。两条规则都以 eventAt 为准，而不是「有没有标记过」：
 * - 归档：只隐藏归档那一刻及之前的事件。会话之后又失败、又等确认时 eventAt 会变新，
 *   条目重新出现——否则归档一次就等于永久屏蔽这个会话。
 * - 稍后：到点之前隐藏；但需要介入的类型（needs_input/failed/batch_paused/schedule_failed）
 *   只要在点「稍后」之后又发生了新事件就提前唤醒，不会被压到时间到。
 */
export function isInboxVisible(
  item: Candidate,
  state: InboxStateView,
  nowMs: number,
): boolean {
  const eventAt = timeOf(item.eventAt);
  const archivedAt = state.archivedAt[item.id];
  if (archivedAt && eventAt <= timeOf(archivedAt)) return false;
  const until = state.snoozedUntil[item.id];
  if (!until) return true;
  const untilMs = timeOf(until);
  if (nowMs >= untilMs) return true;
  if (!WAKE_KINDS.has(item.kind)) return false;
  const snoozedAt = state.snoozedAt[item.id];
  return snoozedAt ? eventAt > timeOf(snoozedAt) : false;
}

/** 未读：没有 readAt 一律算未读；有的话比事件时间，新事件会把条目重新变成未读。 */
function isUnread(item: Candidate, state: InboxStateView): boolean {
  const readAt = state.readAt[item.id];
  if (!readAt) return true;
  return timeOf(item.eventAt) > timeOf(readAt);
}

/**
 * 聚合收件箱。所有数据源和 now 都由调用方注入，不读文件也不读全局时间，
 * 方便直接对规则做单元测试。排序：priority 升序，同优先级按事件时间倒序。
 */
export function collectInbox(input: {
  sessions: readonly SessionSummary[];
  batchWatches?: readonly BatchWatchView[];
  schedules?: readonly Schedule[];
  state?: InboxStateView;
  now: Date;
}): InboxResult {
  const state = input.state ?? emptyInboxState();
  const nowMs = input.now.getTime();
  const candidates = [
    ...sessionCandidates(input.sessions),
    ...batchCandidates(input.batchWatches ?? []),
    ...scheduleCandidates(input.schedules ?? []),
  ];
  const items = candidates
    .filter((item) => isInboxVisible(item, state, nowMs))
    .map((item) => ({ ...item, unread: isUnread(item, state) }))
    .sort((a, b) =>
      a.priority - b.priority
      || timeOf(b.eventAt) - timeOf(a.eventAt)
      || a.id.localeCompare(b.id));
  return {
    items,
    counts: { unread: items.filter((item) => item.unread).length, total: items.length },
    ids: candidates.map((item) => item.id),
  };
}

type StateField = "readAt" | "snoozedUntil" | "snoozedAt" | "archivedAt";

const STATE_FIELDS: readonly StateField[] = ["readAt", "snoozedUntil", "snoozedAt", "archivedAt"];

/** 只接受能解析的 ISO 时间；读盘时用来挡掉被改坏的值。 */
function parseStoredTime(value: unknown): string | undefined {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) return undefined;
  return new Date(value).toISOString();
}

function normalizeId(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new InboxError(400, "条目 id 不能为空");
  const id = value.trim();
  if (id.length > MAX_ID_LENGTH) throw new InboxError(400, "条目 id 不合法");
  return id;
}

/** 批量 id：必须是数组，逐个校验并去重（保留首次顺序）。 */
export function normalizeInboxIds(value: unknown): string[] {
  if (!Array.isArray(value)) throw new InboxError(400, "ids 必须是数组");
  if (value.length > MAX_INBOX_IDS) throw new InboxError(400, `一次最多处理 ${MAX_INBOX_IDS} 条`);
  const ids: string[] = [];
  for (const item of value) {
    const id = normalizeId(item);
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * inbox.json 的读写：四张 id → ISO 时间的表，任何写操作都立即原子落盘（0600）。
 * 整份文件坏掉时按「没有状态」继续（全部条目未读），不抛错也不拖垮服务——
 * 收件箱状态是可再生的派生数据，丢了最多是重新显示成未读，比启动失败好。
 */
export class InboxStore {
  private state: InboxStateView = emptyInboxState();
  private readonly file: string;

  constructor(dataDir: string, private readonly now: () => Date = () => new Date()) {
    this.file = path.join(dataDir, "inbox.json");
    this.load();
  }

  private load(): void {
    if (!fs.existsSync(this.file)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(this.file, "utf8"));
    } catch {
      console.warn(`收件箱状态文件无法解析，已按空状态启动：${this.file}`);
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      console.warn(`收件箱状态文件格式不对，已按空状态启动：${this.file}`);
      return;
    }
    const record = parsed as Record<string, unknown>;
    for (const field of STATE_FIELDS) {
      const table = record[field];
      if (!table || typeof table !== "object" || Array.isArray(table)) continue;
      // 单条坏数据只跳过（不打印值，可能带用户内容），其余照常加载。
      for (const [id, value] of Object.entries(table as Record<string, unknown>)) {
        if (!id || id.length > MAX_ID_LENGTH) continue;
        const at = parseStoredTime(value);
        if (at) this.state[field][id] = at;
      }
    }
  }

  private persist(): void {
    const data: InboxStateView = emptyInboxState();
    // 按 id 排序落盘，避免同样的内容因为插入顺序不同产生无意义的文件变化。
    for (const field of STATE_FIELDS) {
      for (const id of Object.keys(this.state[field]).sort()) {
        data[field][id] = this.state[field][id]!;
      }
    }
    writeFileAtomic(this.file, JSON.stringify(data, null, 2), { mode: 0o600 });
  }

  /** 先改内存再落盘；写盘失败时回滚到改动前的快照并重新抛出。 */
  private commit(apply: () => void): void {
    const snapshot = this.snapshot();
    apply();
    try {
      this.persist();
    } catch (error) {
      this.state = snapshot;
      throw error;
    }
  }

  /** 深拷贝：聚合和回滚都不该拿到能被后续写操作改掉的引用。 */
  snapshot(): InboxStateView {
    return {
      readAt: { ...this.state.readAt },
      snoozedUntil: { ...this.state.snoozedUntil },
      snoozedAt: { ...this.state.snoozedAt },
      archivedAt: { ...this.state.archivedAt },
    };
  }

  /**
   * 清理：删掉 90 天前的状态，以及已经不在候选列表里的条目（会话被删/归档后
   * 它的状态再也用不到）。liveIds 为 undefined 时只按时间清理。
   * 返回是否真的删过东西，调用方据此决定要不要写盘。
   */
  prune(liveIds?: readonly string[]): boolean {
    const cutoff = this.now().getTime() - INBOX_STATE_RETENTION_DAYS * 86_400_000;
    const live = liveIds ? new Set(liveIds) : undefined;
    let changed = false;
    const drop = (field: StateField, id: string): void => {
      delete this.state[field][id];
      changed = true;
    };
    for (const field of STATE_FIELDS) {
      for (const [id, at] of Object.entries(this.state[field])) {
        // 未来的 snoozedUntil 必须留着，否则「稍后」会在清理后立刻失效。
        if (field === "snoozedUntil" && timeOf(at) > this.now().getTime()) continue;
        if (timeOf(at) < cutoff) {
          drop(field, id);
          continue;
        }
        if (live && !live.has(id)) drop(field, id);
      }
    }
    if (changed) {
      try {
        this.persist();
      } catch (error) {
        // 清理只是维护动作，写盘失败不该让 GET /api/inbox 失败；下次再试。
        console.warn(
          `收件箱状态清理写盘失败：${error instanceof Error ? error.message : "未知错误"}`,
        );
      }
    }
    return changed;
  }

  /** 标记已读：时间统一取当前时刻，之后发生的新事件会重新变成未读。 */
  markRead(ids: readonly string[]): void {
    if (ids.length === 0) return;
    const at = this.now().toISOString();
    this.commit(() => {
      for (const id of ids) this.state.readAt[id] = at;
    });
  }

  /** 标记未读：直接删掉 readAt，比写一个很早的时间更干净。 */
  markUnread(ids: readonly string[]): void {
    if (ids.length === 0) return;
    const present = ids.filter((id) => this.state.readAt[id] !== undefined);
    if (present.length === 0) return;
    this.commit(() => {
      for (const id of present) delete this.state.readAt[id];
    });
  }

  /**
   * 稍后处理。until 为 null 表示取消；设置时同时记下 snoozedAt，
   * 提前唤醒要靠它判断「新事件是不是发生在点稍后之后」。
   */
  snooze(id: string, until: string | null): void {
    if (until === null) {
      if (this.state.snoozedUntil[id] === undefined && this.state.snoozedAt[id] === undefined) return;
      this.commit(() => {
        delete this.state.snoozedUntil[id];
        delete this.state.snoozedAt[id];
      });
      return;
    }
    const at = parseStoredTime(until);
    if (!at) throw new InboxError(400, "稍后处理的时间格式不对");
    if (Date.parse(at) <= this.now().getTime()) {
      throw new InboxError(400, "稍后处理的时间必须晚于现在");
    }
    const snoozedAt = this.now().toISOString();
    this.commit(() => {
      this.state.snoozedUntil[id] = at;
      this.state.snoozedAt[id] = snoozedAt;
    });
  }

  /** 归档 / 取消归档。归档只隐藏当前这次事件，之后的新事件仍会重新出现。 */
  archive(id: string, archived = true): void {
    if (!archived) {
      if (this.state.archivedAt[id] === undefined) return;
      this.commit(() => {
        delete this.state.archivedAt[id];
      });
      return;
    }
    const at = this.now().toISOString();
    this.commit(() => {
      this.state.archivedAt[id] = at;
      // 归档等于处理完了：顺手标已读，取消归档后不会突然冒出一堆未读。
      this.state.readAt[id] = at;
    });
  }
}


