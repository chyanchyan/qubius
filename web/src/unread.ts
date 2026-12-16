import type { Phase } from "./api";
import type { InboxItem, InboxItemKind } from "./api-inbox";

/**
 * 未读条目的纯展示逻辑：
 * - 项目列表把同一个项目的未读条目汇总成一个胶囊；
 * - 会话列表把未读条目标在对应的会话（或监听任务）行上。
 * 组件只负责渲染，这里做聚合、文案和色调判定，可以直接做单元测试。
 */

/** 类型标签，界面上用小胶囊区分未读条目的来源。 */
export const UNREAD_KIND_LABEL: Record<InboxItemKind, string> = {
  needs_input: "等待确认",
  setup: "等待配置",
  failed: "失败",
  stopped: "已停止",
  completed: "已完成",
  batch_paused: "批量监听",
  schedule_failed: "定时任务失败",
};

/** 会生成未读条目的会话阶段；queued / running 不进未读。 */
export const UNREAD_PHASES: ReadonlySet<Phase> = new Set<Phase>([
  "needs_input",
  "setup",
  "failed",
  "stopped",
  "completed",
]);

export function isUnreadPhase(phase: Phase): boolean {
  return UNREAD_PHASES.has(phase);
}

export type UnreadTone = "bad" | "wait" | "stop" | "ok";

const TONE_BY_KIND: Record<InboxItemKind, UnreadTone> = {
  needs_input: "wait",
  setup: "wait",
  failed: "bad",
  stopped: "stop",
  completed: "ok",
  batch_paused: "wait",
  schedule_failed: "bad",
};

/** 严重程度；一个项目有多种未读时取最严重的色调。 */
const TONE_RANK: Record<UnreadTone, number> = {
  bad: 3,
  wait: 2,
  stop: 1,
  ok: 0,
};

const KIND_ORDER: readonly InboxItemKind[] = [
  "needs_input",
  "setup",
  "failed",
  "batch_paused",
  "schedule_failed",
  "stopped",
  "completed",
];

export function unreadTone(kind: InboxItemKind): UnreadTone {
  return TONE_BY_KIND[kind];
}

/** 会话/监听行上的未读胶囊文案，例如「未读 · 等待确认」。 */
export function unreadKindCapsule(kind: InboxItemKind): string {
  return `未读 · ${UNREAD_KIND_LABEL[kind]}`;
}

export interface UnreadSummary {
  count: number;
  tone: UnreadTone;
  /** 按优先级排列的种类分布，用于 title / aria-label。 */
  parts: string[];
}

/** 汇总一组未读条目；没有未读时返回 null。只统计 `unread: true` 的条目。 */
export function summarizeUnread(items: readonly InboxItem[]): UnreadSummary | null {
  const counts = new Map<InboxItemKind, number>();
  let tone: UnreadTone = "ok";
  let count = 0;
  for (const item of items) {
    if (!item.unread) continue;
    count += 1;
    counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
    const nextTone = TONE_BY_KIND[item.kind];
    if (TONE_RANK[nextTone] > TONE_RANK[tone]) tone = nextTone;
  }
  if (count === 0) return null;
  const parts: string[] = [];
  for (const kind of KIND_ORDER) {
    const n = counts.get(kind);
    if (n) parts.push(`${n} ${UNREAD_KIND_LABEL[kind]}`);
  }
  return { count, tone, parts };
}

export interface ProjectUnreadSummary extends UnreadSummary {
  /** 项目列表胶囊上的文字，例如「3 未读」。 */
  label: string;
  /** 悬停提示与读屏文案，例如「3 条未读：2 等待确认、1 失败」。 */
  title: string;
}

export function projectUnreadSummary(
  items: readonly InboxItem[],
  projectId: string,
): ProjectUnreadSummary | null {
  const summary = summarizeUnread(
    items.filter((item) => item.projectId === projectId),
  );
  if (!summary) return null;
  return {
    ...summary,
    label: `${summary.count} 未读`,
    title: `${summary.count} 条未读：${summary.parts.join("、")}`,
  };
}

/** 未读会话条目按会话 id 索引；只保留未读项，每个会话最多一条。 */
export function unreadBySessionId(items: readonly InboxItem[]): Map<string, InboxItem> {
  const map = new Map<string, InboxItem>();
  for (const item of items) {
    if (!item.unread || !item.sessionId) continue;
    map.set(item.sessionId, item);
  }
  return map;
}

/** 未读监听条目按监听 id 索引（服务端 id 为 `batch:<id>`）。 */
export function unreadByWatchId(items: readonly InboxItem[]): Map<string, InboxItem> {
  const map = new Map<string, InboxItem>();
  for (const item of items) {
    if (!item.unread || item.kind !== "batch_paused" || !item.id.startsWith("batch:")) continue;
    map.set(item.id.slice("batch:".length), item);
  }
  return map;
}

/** 当前项目里未读的定时任务失败条目 id；打开定时任务面板后据此标已读。 */
export function unreadScheduleIds(items: readonly InboxItem[], projectId: string): string[] {
  const ids: string[] = [];
  for (const item of items) {
    if (item.unread && item.projectId === projectId && item.kind === "schedule_failed") {
      ids.push(item.id);
    }
  }
  return ids;
}
